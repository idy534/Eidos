from __future__ import annotations

import base64
from collections import OrderedDict
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from threading import Lock
import uuid
from typing import Literal

from eidos_runtime.db.database import (
    CommittedMutation,
    Database,
    Repository,
    canonical_hash,
    now_ms as _now_ms,
)
from eidos_runtime.db.errors import (
    InvalidCursorError,
    ResourceNotFoundError,
    SessionActiveError,
    WorkspaceBoundaryError,
)
from eidos_runtime.db.events import append_event, event_from_row
from eidos_runtime.db.file_identity import encode_file_identity
from eidos_runtime.db.mappers import (
    _json_bytes,
    _run_from_row,
    _snapshot_item,
)
from eidos_runtime.file_limits import TOOL_TEXT_PAGE_CHARACTERS
from eidos_runtime.models.tool_text import TOOL_CONTENT_CHUNK_BYTES, ToolContentChunk, ToolTextPage
from eidos_runtime.domain.project_workspace import SessionRoot
from eidos_runtime.domain.session import (
    DeletedSession,
    Session,
    SessionExecutionMode,
    SessionPage,
    SessionProjection,
    SessionProjectionPage,
)
from eidos_runtime.domain.project import default_project_name, direct_project_id
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.persistence.mappers.session import (
    deleted_session_from_legacy_dict,
    deleted_session_to_legacy_dict,
    session_from_legacy_dict,
    session_from_row,
    session_projection_from_row,
    session_to_legacy_dict,
    session_to_operation_dict,
)
from eidos_runtime.runtime.state_machine import EventType
from eidos_runtime.workspace.projectless import projectless_root

DEFAULT_LIST_LIMIT = 50
SESSION_CURSOR_PREFIX = "session-v3:"
MAX_SNAPSHOT_BYTES = 768 * 1024
MAX_DECLARED_OUTPUT_SUMMARIES = 200
_DRIVE_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")
_HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
_CTRL_OR_BACKSLASH_RE = re.compile(r"[\x00-\x1f\x7f\\]")

_SESSION_ACTIVITY_AT_SQL = (
    "CASE"
    " WHEN typeof(s.updated_at) != 'integer' THEN s.updated_at"
    " WHEN typeof(s.created_at) != 'integer' THEN s.created_at"
    " ELSE MAX("
    "   s.created_at,"
    "   COALESCE((SELECT MAX(r.updated_at) FROM runs r WHERE r.session_id = s.id), s.created_at)"
    " )"
    " END"
)

SESSION_SELECT = f"""
    SELECT s.creation_seq, s.id, s.workspace_root, s.worktree_id, s.project_id, s.workspace_roots_json,
           s.associated_worktree_id,
           s.execution_mode, s.title,
           (SELECT source_json FROM session_forks WHERE session_id=s.id) AS fork_source_json,
           CASE WHEN automation_creation.id IS NOT NULL THEN automation_source.origin_json END AS automation_origin_json,
           automation_creation.config_json AS automation_config_json,
           s.created_at, {_SESSION_ACTIVITY_AT_SQL} AS updated_at, s.remote_connection_id,
           CASE
             WHEN EXISTS (
               SELECT 1 FROM runs active
               WHERE active.session_id = s.id
                 AND active.status IN (
                   'queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'
                 )
             ) THEN 'in_progress'
             ELSE COALESCE((
               SELECT CASE latest.status
                 WHEN 'succeeded' THEN 'completed'
                 WHEN 'failed' THEN 'failed'
                 WHEN 'stopped' THEN 'failed'
                 WHEN 'interrupted' THEN 'failed'
                 WHEN 'canceled' THEN 'canceled'
                 ELSE 'new'
               END
               FROM runs latest
               WHERE latest.session_id = s.id
               ORDER BY latest.creation_seq DESC
               LIMIT 1
             ), 'new')
           END AS task_status,
           (SELECT active.status FROM runs active
            WHERE active.session_id = s.id
              AND active.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
            ORDER BY CASE active.status WHEN 'waiting_approval' THEN 0 ELSE 1 END,
                     active.creation_seq DESC LIMIT 1) AS active_run_status,
           COALESCE(p.id, direct_p.id) AS projection_project_id,
           s.workspace_root AS projection_workspace_root,
           CASE WHEN json_array_length(s.workspace_roots_json)>0
                THEN json_extract(s.workspace_roots_json,'$[0].repository_root') IS NOT NULL
                ELSE COALESCE(w.repository_root,p.git_repository_root,direct_p.git_repository_root) IS NOT NULL
           END AS projection_git_available,
           w.id AS projection_worktree_id,
           COALESCE(w.repository_root,p.git_repository_root,p.workspace_root) AS projection_repository_root,
           w.worktree_root AS projection_worktree_root,
           w.base_ref AS projection_base_ref,
           w.base_commit AS projection_base_commit,
           w.checkout_branch AS projection_branch,
           w.state AS projection_worktree_state
    FROM sessions s
    LEFT JOIN worktrees w ON w.id = s.worktree_id
    LEFT JOIN projects p ON p.id = w.project_id
    LEFT JOIN projects direct_p ON direct_p.id = s.project_id OR (s.project_id IS NULL AND direct_p.workspace_root = s.workspace_root)
    LEFT JOIN automation_run_origins automation_source ON automation_source.run_id = (
        SELECT r.id FROM runs r JOIN automation_run_origins a ON a.run_id=r.id
        WHERE r.session_id=s.id ORDER BY r.creation_seq LIMIT 1
    )
    LEFT JOIN scheduled_occurrences automation_creation
        ON automation_creation.id=json_extract(automation_source.origin_json,'$.occurrenceId')
        AND automation_creation.session_id=s.id
        AND json_extract(automation_creation.config_json,'$.target.kind')='new_session'
"""

class SessionRepository(Repository):
    def __init__(self, database: Database) -> None:
        super().__init__(database)
        # Freeze only list order. Each page reads current facts from SQLite.
        self._orders: OrderedDict[str, tuple[int, ...]] = OrderedDict()
        self._orders_lock = Lock()

    def create_session(
        self,
        workspace_root: str,
        *,
        worktree_id: str | None = None,
        execution_mode: SessionExecutionMode = SessionExecutionMode.LOCAL,
        project_id: str | None = None,
        workspace_roots: tuple[SessionRoot, ...] | None = None,
        operation_id: str | None = None,
        operation_request: dict[str, object] | None = None,
        session_id: str | None = None,
        associated_worktree_id: str | None = None,
        projectless: bool = False,
    ) -> Session:
        return self.create_session_committed(
            workspace_root,
            worktree_id=worktree_id,
            execution_mode=execution_mode,
            project_id=project_id,
            workspace_roots=workspace_roots,
            operation_id=operation_id,
            operation_request=operation_request,
            session_id=session_id,
            associated_worktree_id=associated_worktree_id,
            projectless=projectless,
        ).value

    def create_session_committed(
        self,
        workspace_root: str,
        *,
        worktree_id: str | None = None,
        execution_mode: SessionExecutionMode = SessionExecutionMode.LOCAL,
        project_id: str | None = None,
        workspace_roots: tuple[SessionRoot, ...] | None = None,
        operation_id: str | None = None,
        operation_request: dict[str, object] | None = None,
        session_id: str | None = None,
        associated_worktree_id: str | None = None,
        projectless: bool = False,
        projectless_creation_id: str | None = None,
        remote_connection_id: str | None = None,
        title: str | None = None,
        transaction_connection: sqlite3.Connection | None = None,
    ) -> CommittedMutation[Session]:
        workspace = _canonical_workspace(workspace_root)
        if projectless and workspace.parent.parent != projectless_root():
            raise WorkspaceBoundaryError("projectless workspace is outside its managed root")
        if self._workspace_overlaps_data(
            workspace,
        ):
            raise WorkspaceBoundaryError("workspace overlaps runtime data")
        metadata = workspace.stat()
        workspace_dev = encode_file_identity(metadata.st_dev)
        workspace_inode = encode_file_identity(metadata.st_ino)
        session_id = session_id or str(uuid.uuid4())
        now = _now_ms()
        if title is not None and (not title or len(title) > 60 or len(title.encode("utf-8")) > 120):
            raise ValueError("session title is invalid")
        try:
            execution_mode = SessionExecutionMode(execution_mode)
        except ValueError as error:
            raise ValueError("invalid session execution mode") from error
        if execution_mode is SessionExecutionMode.LOCAL and worktree_id is not None:
            raise ValueError("local Session must not have a Worktree binding")
        if projectless and (
            execution_mode is not SessionExecutionMode.LOCAL
            or worktree_id is not None
            or project_id is not None
        ):
            raise ValueError("projectless Session must use local execution without a binding")
        if associated_worktree_id is not None:
            raise ValueError("new Session must not have an associated Worktree")
        if execution_mode is SessionExecutionMode.WORKTREE and worktree_id is None:
            raise ValueError("worktree Session must have a Worktree binding")
        if execution_mode is SessionExecutionMode.WORKTREE:
            associated_worktree_id = worktree_id

        if remote_connection_id is not None and not projectless:
            raise ValueError("remote connections require a projectless session")

        def write(connection: sqlite3.Connection) -> CommittedMutation[Session]:
            if remote_connection_id is not None:
                RemoteConnectionRepository.require_active(connection, remote_connection_id)
            session = session_from_row({
                "id": session_id, "workspace_root": str(workspace), "worktree_id": worktree_id,
                "associated_worktree_id": associated_worktree_id, "execution_mode": execution_mode.value,
                "title": title, "task_status": "new", "created_at": now, "updated_at": now,
                "remote_connection_id": remote_connection_id,
            })
            if projectless_creation_id is not None:
                reservation = connection.execute(
                    "SELECT * FROM projectless_workspace_creations WHERE operation_id = ?",
                    (projectless_creation_id,),
                ).fetchone()
                if reservation is None or reservation["status"] != "created" or (
                    reservation["session_id"], reservation["workspace_root"],
                    reservation["workspace_dev"], reservation["workspace_inode"], reservation["workspace_uid"],
                ) != (session_id, str(workspace), workspace_dev, workspace_inode, metadata.st_uid):
                    raise WorkspaceBoundaryError("projectless workspace identity changed")
            if worktree_id is not None:
                worktree = connection.execute(
                    """
                    SELECT p.id, w.repository_root
                    FROM worktrees w
                    JOIN projects p ON p.id = w.project_id
                    WHERE w.id = ?
                    """,
                    (worktree_id,),
                ).fetchone()
                if worktree is None:
                    raise ResourceNotFoundError("worktree not found")
                source_root = worktree["repository_root"]
                if source_root is None or not workspace.is_relative_to(Path(source_root)):
                    raise WorkspaceBoundaryError(
                        "session repository does not match worktree"
                    )
                if project_id is not None and worktree["id"] != project_id:
                    raise WorkspaceBoundaryError(
                        "session project does not match worktree"
                    )
            elif project_id is not None:
                project = connection.execute(
                    "SELECT id, workspace_root FROM projects WHERE id = ?",
                    (project_id,),
                ).fetchone()
                if project is None:
                    raise ResourceNotFoundError("project not found")
                if project["workspace_root"] != str(workspace) and workspace_roots is None:
                    raise WorkspaceBoundaryError("session workspace does not match project")
            elif not projectless:
                connection.execute(
                    """
                    INSERT OR IGNORE INTO projects (
                        id, name, workspace_root, git_repository_root,
                        git_common_dir, created_at, updated_at
                    ) VALUES (?, ?, ?, NULL, NULL, ?, ?)
                    """,
                    (
                        direct_project_id(str(workspace)),
                        default_project_name(str(workspace)),
                        str(workspace),
                        now,
                        now,
                    ),
                )
            connection.execute(
                """
                INSERT INTO sessions (
                    id, workspace_root, workspace_dev, workspace_inode,
                    workspace_uid, worktree_id, execution_mode,
                    associated_worktree_id, title, created_at, updated_at, remote_connection_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    str(workspace),
                    workspace_dev,
                    workspace_inode,
                    metadata.st_uid,
                    worktree_id,
                    execution_mode.value,
                    associated_worktree_id,
                    title,
                    now,
                    now,
                    remote_connection_id,
                ),
            )
            if not projectless:
                from eidos_runtime.persistence.project_workspaces import ensure_project_root, project_roots, capture_session_roots
                from eidos_runtime.persistence.mappers.worktree import project_from_row
                bound_project = project_id
                if bound_project is None and worktree_id is not None:
                    bound_project = connection.execute("SELECT project_id FROM worktrees WHERE id=?", (worktree_id,)).fetchone()[0]
                if bound_project is None:
                    bound_project = connection.execute("SELECT id FROM projects WHERE workspace_root=?", (str(workspace),)).fetchone()[0]
                project_row = connection.execute("SELECT * FROM projects WHERE id=?", (bound_project,)).fetchone()
                saved = ensure_project_root(connection, project_from_row(project_row))
                project_git_metadata_changed = False
                if workspace_roots is not None:
                    from eidos_runtime.persistence.project_workspaces import verify_session_roots
                    verify_session_roots(workspace_roots)
                    if not workspace_roots or workspace_roots[0].path != str(workspace):
                        raise WorkspaceBoundaryError("session workspace snapshot does not match its source")
                    roots = workspace_roots
                    from eidos_runtime.persistence.project_workspaces import sync_project_git_metadata
                    project_git_metadata_changed = sync_project_git_metadata(
                        connection,
                        saved,
                        roots,
                        updated_at=now,
                    )
                else:
                    roots = capture_session_roots(project_roots(connection, bound_project))
                    roots = tuple(sorted(roots, key=lambda root: root.id != saved.primary_root_id))
                connection.execute("UPDATE sessions SET project_id=?,workspace_roots_json=? WHERE id=?", (
                    bound_project, json.dumps([root.model_dump(mode="json") for root in roots]), session_id,
                ))
                session = session.model_copy(update={"project_id": bound_project, "roots": roots})
            else:
                project_git_metadata_changed = False
            events = []
            if project_git_metadata_changed:
                events.append(
                    append_event(
                        connection,
                        EventType.PROJECT_UPDATED,
                        now,
                        {"id": bound_project},
                    )
                )
            event = append_event(
                connection,
                EventType.SESSION_CREATED,
                now,
                {"session": session_to_legacy_dict(session)},
                session_id=session_id,
            )
            events.append(event)
            if projectless_creation_id is not None:
                connection.execute(
                    "UPDATE projectless_workspace_creations SET status = 'completed' WHERE operation_id = ?",
                    (projectless_creation_id,),
                )
            return CommittedMutation(session, tuple(events))

        if transaction_connection is not None:
            return write(transaction_connection)
        return self._write_committed(
            write,
            operation_id=operation_id,
            operation_scope="session/create",
            operation_request=operation_request or {
                "workspaceRoot": str(workspace),
                "projectless": projectless,
                **({"remoteConnectionId": remote_connection_id} if remote_connection_id is not None else {}),
                **({"projectId": project_id} if project_id is not None else {}),
                **({"roots": [root.model_dump(mode="json") for root in workspace_roots]} if workspace_roots is not None else {}),
                **({"title": title} if title is not None else {}),
            },
            serialize_value=session_to_operation_dict,
            deserialize_value=session_from_legacy_dict,
        )

    def list_sessions(
        self, *, limit: int = DEFAULT_LIST_LIMIT, cursor: str | None = None
    ) -> SessionPage:
        page, next_cursor = self._list_session_rows(limit=limit, cursor=cursor)
        return SessionPage(
            items=tuple(session_from_row(row) for row in page),
            next_cursor=next_cursor,
        )

    def list_session_projections(
        self, *, limit: int = DEFAULT_LIST_LIMIT, cursor: str | None = None
    ) -> SessionProjectionPage:
        page, next_cursor = self._list_session_rows(limit=limit, cursor=cursor)
        return SessionProjectionPage(
            items=tuple(session_projection_from_row(row) for row in page),
            next_cursor=next_cursor,
        )

    def _list_session_rows(
        self, *, limit: int, cursor: str | None
    ) -> tuple[list[sqlite3.Row], str | None]:
        key, offset = _decode_cursor(cursor) if cursor is not None else (None, 0)
        with self.database.read_scope(), self.lock:
            connection = self._connection()
            with self._orders_lock:
                order = self._orders.get(key) if key else None
                if order is not None:
                    self._orders.move_to_end(key)
            if order is None:
                order = tuple(row[0] for row in connection.execute(
                    "SELECT s.creation_seq FROM sessions s WHERE s.internal_kind IS NULL "
                    f"ORDER BY {_SESSION_ACTIVITY_AT_SQL} DESC, s.creation_seq DESC"
                ))
                if key or len(order) > limit:
                    # After restart or eviction only resume if the exact order
                    # can be reconstructed. Otherwise the client must reload.
                    current = canonical_hash(order)
                    if key and key != current:
                        raise InvalidCursorError("session list changed")
                    key = current
                    with self._orders_lock:
                        self._orders[key] = order
                        self._orders.move_to_end(key)
                        while len(self._orders) > 8:
                            self._orders.popitem(last=False)
            if key and offset >= len(order):
                raise InvalidCursorError("cursor is invalid")

            page = []
            while offset < len(order):
                # Fetch one extra live row. Deleted sessions leave gaps in the
                # original order and must not shift later pages.
                batch = order[offset:offset + limit + 1]
                rows = connection.execute(
                    SESSION_SELECT + " WHERE s.internal_kind IS NULL "
                    "AND s.creation_seq IN (SELECT value FROM json_each(?))",
                    (json.dumps(batch),),
                )
                by_seq = {row["creation_seq"]: row for row in rows}
                for seq in batch:
                    if seq in by_seq:
                        if len(page) == limit:
                            return page, _encode_cursor(key, offset)
                        page.append(by_seq[seq])
                    offset += 1
            return page, None

    def read_session(self, session_id: str) -> Session | None:
        with self.lock:
            row = self._connection().execute(
                SESSION_SELECT + " WHERE s.id = ?",
                (session_id,),
            ).fetchone()
        return session_from_row(row) if row is not None else None

    def legacy_project_local_session_create_result(
        self,
        operation_id: str,
        project_id: str,
    ) -> dict[str, object] | None:
        """Replay completed pre-project-binding Session creates safely.

        Older builds hashed a project-bound local create as only its canonical
        workspace root and ``projectless`` flag. The old request hash cannot
        identify the Project, so the persisted Session remains the authority
        for deciding whether this retry belongs to the selected Project.
        """

        with self.lock:
            row = self._connection().execute(
                "SELECT request_hash, status, result_json FROM operations "
                "WHERE id = ? AND scope = 'session/create'",
                (operation_id,),
            ).fetchone()
        if row is None or row["status"] != "completed" or row["result_json"] is None:
            return None
        try:
            result = json.loads(row["result_json"])
        except (TypeError, json.JSONDecodeError):
            return None
        if not isinstance(result, dict):
            return None
        session_id = result.get("id")
        stored_root = result.get("workspaceRoot")
        if not isinstance(session_id, str) or not isinstance(stored_root, str):
            return None
        if not Path(stored_root).is_absolute():
            return None
        legacy_request = {"workspaceRoot": stored_root, "projectless": False}
        if row["request_hash"] != canonical_hash(legacy_request):
            return None

        session = self.read_session(session_id)
        if (
            session is None
            or session.project_id != project_id
            or session.workspace_root != stored_root
            or session.execution_mode is not SessionExecutionMode.LOCAL
            or session.worktree_id is not None
        ):
            return None
        return result

    def find_for_worktree(self, worktree_id: str) -> Session | None:
        """Return the oldest Session bound to or associated with a Worktree."""

        with self.lock:
            row = self._connection().execute(
                SESSION_SELECT
                + " WHERE s.worktree_id = ? OR s.associated_worktree_id = ?"
                + " ORDER BY s.created_at ASC LIMIT 1",
                (worktree_id, worktree_id),
            ).fetchone()
        return session_from_row(row) if row is not None else None

    def read_session_projection(self, session_id: str) -> SessionProjection | None:
        with self.database.read_scope(), self.lock:
            row = self._connection().execute(
                SESSION_SELECT + " WHERE s.id = ?",
                (session_id,),
            ).fetchone()
        return session_projection_from_row(row) if row is not None else None

    def session_is_projectless(self, session_id: str) -> bool:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT 1
                FROM sessions s
                WHERE s.id = ?
                  AND s.worktree_id IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM projects p WHERE p.id = s.project_id OR (s.project_id IS NULL AND p.workspace_root = s.workspace_root)
                  )
                """,
                (session_id,),
            ).fetchone()
        return row is not None

    def run_is_projectless(self, run_id: str) -> bool:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT 1
                FROM runs r
                JOIN sessions s ON s.id = r.session_id
                WHERE r.id = ?
                  AND s.worktree_id IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM projects p WHERE p.id = s.project_id OR (s.project_id IS NULL AND p.workspace_root = s.workspace_root)
                  )
                """,
                (run_id,),
            ).fetchone()
        return row is not None

    def rename_session(
        self,
        session_id: str,
        title: str,
        *,
        operation_id: str | None = None,
    ) -> Session:
        return self.rename_session_committed(
            session_id, title, operation_id=operation_id
        ).value

    def rename_session_committed(
        self,
        session_id: str,
        title: str,
        *,
        operation_id: str | None = None,
    ) -> CommittedMutation[Session]:
        if not title or len(title) > 60 or len(title.encode("utf-8")) > 120:
            raise ValueError("session title is invalid")
        now = _now_ms()

        def write(connection: sqlite3.Connection) -> CommittedMutation[Session]:
            updated = connection.execute(
                "UPDATE sessions SET title = ? WHERE id = ?",
                (title, session_id),
            )
            if updated.rowcount != 1:
                raise ResourceNotFoundError("session not found")
            event = append_event(
                connection,
                EventType.SESSION_TITLE_UPDATED,
                now,
                {"title": title},
                session_id=session_id,
            )
            row = connection.execute(
                SESSION_SELECT + " WHERE s.id = ?", (session_id,)
            ).fetchone()
            return CommittedMutation(session_from_row(row), (event,))

        return self._write_committed(
            write,
            operation_id=operation_id,
            operation_scope="session/rename",
            operation_request={"sessionId": session_id, "title": title},
            serialize_value=session_to_legacy_dict,
            deserialize_value=session_from_legacy_dict,
        )

    def begin_title_generation_committed(
        self, session_id: str
    ) -> CommittedMutation[Session]:
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT id FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("session not found")
            event = append_event(
                connection,
                EventType.SESSION_TITLE_GENERATION_STARTED,
                _now_ms(),
                {},
                session_id=session_id,
            )
        session = self.read_session(session_id)
        assert session is not None
        return CommittedMutation(session, (event,))

    def finish_title_generation_committed(
        self,
        session_id: str,
        title: str,
        *,
        failure_reason: str | None = None,
    ) -> CommittedMutation[Session]:
        if not title or len(title) > 60 or len(title.encode("utf-8")) > 120:
            raise ValueError("session title is invalid")
        events: list[dict[str, object]] = []
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT title FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("session not found")
            now = _now_ms()
            if failure_reason is not None:
                events.append(append_event(
                    connection,
                    EventType.SESSION_TITLE_GENERATION_FAILED,
                    now,
                    {"reason": failure_reason},
                    session_id=session_id,
                ))
            if row["title"] is None:
                connection.execute(
                    """
                    UPDATE sessions SET title = ?
                    WHERE id = ? AND title IS NULL
                    """,
                    (title, session_id),
                )
                events.append(append_event(
                    connection,
                    EventType.SESSION_TITLE_UPDATED,
                    now,
                    {"title": title},
                    session_id=session_id,
                ))
        session = self.read_session(session_id)
        assert session is not None
        return CommittedMutation(session, tuple(events))

    def delete_session(
        self,
        session_id: str,
        *,
        operation_id: str | None = None,
    ) -> DeletedSession:
        return self.delete_session_committed(
            session_id, operation_id=operation_id
        ).value

    def list_empty_session_ids_for_project(self, project_id: str) -> tuple[str, ...]:
        """Find legacy no-Run Sessions that are safe to remove during Project delete."""

        with self.lock:
            rows = self._connection().execute(
                """
                SELECT s.id
                FROM sessions s
                LEFT JOIN projects direct_p ON direct_p.id = s.project_id OR (s.project_id IS NULL AND direct_p.workspace_root = s.workspace_root)
                WHERE COALESCE(TRIM(s.title), '') = ''
                  AND NOT EXISTS (
                      SELECT 1 FROM runs r WHERE r.session_id = s.id
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM session_forks f WHERE f.session_id = s.id
                  )
                  AND (
                      direct_p.id = ?
                      OR EXISTS (
                          SELECT 1
                          FROM worktrees w
                          WHERE w.project_id = ?
                            AND (w.id = s.worktree_id OR w.id = s.associated_worktree_id)
                      )
                  )
                ORDER BY s.creation_seq ASC
                """,
                (project_id, project_id),
            ).fetchall()
        return tuple(str(row["id"]) for row in rows)

    def assert_session_deletable(self, session_id: str) -> None:
        """Check the durable preconditions before an external Git removal."""

        with self.lock:
            self._assert_session_deletable(self._connection(), session_id)

    def assert_session_idle(self, session_id: str) -> None:
        with self.lock:
            self._assert_session_deletable(self._connection(), session_id)

    def update_execution_binding_committed(
        self,
        session_id: str,
        *,
        execution_mode: SessionExecutionMode,
        worktree_id: str | None,
        associated_worktree_id: str | None,
    ) -> CommittedMutation[Session]:
        if execution_mode is SessionExecutionMode.LOCAL and worktree_id is not None:
            raise ValueError("local Session must not have an active Worktree")
        if execution_mode is SessionExecutionMode.WORKTREE and (
            worktree_id is None or associated_worktree_id != worktree_id
        ):
            raise ValueError("worktree Session binding is incomplete")
        now = _now_ms()

        def write(connection: sqlite3.Connection) -> CommittedMutation[Session]:
            self._assert_session_deletable(connection, session_id)
            current = connection.execute(
                "SELECT worktree_id, associated_worktree_id FROM sessions "
                "WHERE id = ?",
                (session_id,),
            ).fetchone()
            assert current is not None
            if worktree_id is not None:
                worktree = connection.execute(
                    "SELECT p.workspace_root FROM worktrees w "
                    "JOIN projects p ON p.id = w.project_id WHERE w.id = ?",
                    (worktree_id,),
                ).fetchone()
                if worktree is None:
                    raise ResourceNotFoundError("worktree not found")
                if associated_worktree_id != worktree_id:
                    raise ValueError("active and associated Worktree differ")
            connection.execute(
                "UPDATE sessions SET execution_mode = ?, worktree_id = ?, "
                "associated_worktree_id = ? WHERE id = ?",
                (
                    execution_mode.value,
                    worktree_id,
                    associated_worktree_id,
                    session_id,
                ),
            )
            personal = connection.execute(
                "UPDATE personal_work SET revision=revision+1 WHERE session_id=? RETURNING id", (session_id,)
            ).fetchone()
            if personal:
                append_event(connection, EventType.PERSONAL_CHANGED, now, {"id": personal[0]})
            event = append_event(
                connection,
                EventType.SESSION_HANDOFF_COMPLETED,
                now,
                {
                    "executionMode": execution_mode.value,
                    "worktreeId": worktree_id,
                    "associatedWorktreeId": associated_worktree_id,
                },
                session_id=session_id,
            )
            row = connection.execute(
                SESSION_SELECT + " WHERE s.id = ?", (session_id,)
            ).fetchone()
            return CommittedMutation(session_from_row(row), (event,))

        return self._write_committed(
            write,
            operation_id=None,
            operation_scope="session/handoff-binding",
            operation_request={
                "sessionId": session_id,
                "executionMode": execution_mode.value,
                "worktreeId": worktree_id,
                "associatedWorktreeId": associated_worktree_id,
            },
            serialize_value=session_to_operation_dict,
            deserialize_value=session_from_legacy_dict,
        )

    def delete_session_committed(
        self,
        session_id: str,
        *,
        operation_id: str | None = None,
        transaction_connection: sqlite3.Connection | None = None,
    ) -> CommittedMutation[DeletedSession]:
        def write(
            connection: sqlite3.Connection, session_id: str = session_id,
        ) -> CommittedMutation[DeletedSession]:
            self._assert_session_deletable(connection, session_id)
            from eidos_runtime.persistence.personal import remove_personal_session
            remove_personal_session(connection, session_id)
            from eidos_runtime.memory.lifecycle import invalidate_source
            invalidate_source(connection, session_id, reason='delete')
            children = connection.execute(
                'SELECT child_session_id FROM agent_delegations WHERE parent_run_id IN (SELECT id FROM runs WHERE session_id=?)',
                (session_id,),
            ).fetchall()
            # Delivery entries name files of child Worktrees; they go with the delegation.
            connection.execute("DELETE FROM workspace_deliveries WHERE owner_kind='agent' AND owner_id IN "
                               '(SELECT id FROM agent_delegations WHERE parent_run_id IN (SELECT id FROM runs WHERE session_id=?))', (session_id,))
            connection.execute('DELETE FROM agent_messages WHERE parent_run_id IN (SELECT id FROM runs WHERE session_id=?)', (session_id,))
            connection.execute('DELETE FROM agent_delegations WHERE parent_run_id IN (SELECT id FROM runs WHERE session_id=?)', (session_id,))
            for child in children:
                # Delete borrowed Session facts only; never remove its workspace.
                write(connection, child['child_session_id'])
            # Team rows go first: members reference their Sessions. Member
            # Worktrees were released by the application before this point.
            members = connection.execute(
                'SELECT m.session_id FROM team_members m JOIN teams t ON t.id=m.team_id WHERE t.lead_session_id=?',
                (session_id,)).fetchall()
            connection.execute("DELETE FROM workspace_deliveries WHERE owner_kind='team_member' AND owner_id IN "
                               '(SELECT m.id FROM team_members m JOIN teams t ON t.id=m.team_id WHERE t.lead_session_id=?)', (session_id,))
            connection.execute('DELETE FROM teams WHERE lead_session_id=?', (session_id,))
            for member in members:
                write(connection, member['session_id'])
            connection.execute('DELETE FROM agent_waits WHERE run_id IN (SELECT id FROM runs WHERE session_id=?)', (session_id,))
            run_ids = "SELECT id FROM runs WHERE session_id = ?"
            connection.execute(
                f"DELETE FROM durable_intents WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            # Background task facts reference the Session, its Runs and its
            # ToolCalls; they must go before any of those rows.
            connection.execute(
                "DELETE FROM background_tasks WHERE session_id = ?", (session_id,)
            )
            from eidos_runtime.persistence.browser_grants import delete_session_browser_grants

            delete_session_browser_grants(connection, session_id)
            connection.execute(
                f"DELETE FROM approvals WHERE run_id IN ({run_ids})", (session_id,)
            )
            connection.execute(
                """
                DELETE FROM tool_attempts WHERE tool_call_id IN (
                    SELECT tool_calls.id FROM tool_calls
                    JOIN items ON items.id = tool_calls.item_id
                    WHERE items.session_id = ?
                )
                """,
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM finalization_attempts WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"""
                DELETE FROM checkpoint_actions
                WHERE source_run_id IN ({run_ids})
                   OR target_run_id IN ({run_ids})
                   OR checkpoint_id IN (
                       SELECT id FROM checkpoints WHERE run_id IN ({run_ids})
                   )
                """,
                (session_id, session_id, session_id),
            )
            connection.execute(
                f"DELETE FROM checkpoints WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            # Snapshots outlive their Session (fork sources, cleanup deferred
            # by Git or the filesystem). Keep the row and its artifact for
            # reconciliation, but drop the restrictive Session reference.
            connection.execute(
                "UPDATE worktree_snapshots SET session_id = NULL WHERE session_id = ?",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM run_dependency_bindings WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM run_dependency_snapshots WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM run_repository_retrievals WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"UPDATE model_attempts SET context_snapshot_id = NULL WHERE step_id IN ("
                f"SELECT steps.id FROM steps WHERE steps.run_id IN ({run_ids})"
                f")",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM context_snapshots WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM context_plans WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM verified_compact_summaries WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                """
                DELETE FROM model_attempts WHERE step_id IN (
                    SELECT steps.id FROM steps
                    JOIN runs ON runs.id = steps.run_id
                    WHERE runs.session_id = ?
                )
                """,
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM steps WHERE run_id IN ({run_ids})", (session_id,)
            )
            connection.execute(
                """
                DELETE FROM step_resolution_snapshots
                WHERE run_snapshot_id IN (
                    SELECT id FROM run_resolution_snapshots
                    WHERE run_id IN (
                        SELECT id FROM runs WHERE session_id = ?
                    )
                )
                """,
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM execution_segments WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                f"DELETE FROM input_mailbox WHERE run_id IN ({run_ids})",
                (session_id,),
            )
            connection.execute(
                "DELETE FROM compact_summaries WHERE session_id = ?", (session_id,)
            )
            connection.execute(
                """
                DELETE FROM tool_calls WHERE item_id IN (
                    SELECT id FROM items WHERE session_id = ?
                )
                """,
                (session_id,),
            )
            connection.execute("DELETE FROM items WHERE session_id = ?", (session_id,))
            connection.execute(
                """
                DELETE FROM event_outbox
                WHERE event_id IN (
                    SELECT id FROM events WHERE session_id = ?
                )
                """,
                (session_id,),
            )
            connection.execute(
                "DELETE FROM events WHERE session_id = ?", (session_id,)
            )
            connection.execute(
                """
                DELETE FROM run_resolution_snapshots
                WHERE run_id IN (
                    SELECT id FROM runs WHERE session_id = ?
                )
                """,
                (session_id,),
            )
            connection.execute("DELETE FROM runs WHERE session_id = ?", (session_id,))
            connection.execute(
                """
                DELETE FROM rule_resolution_snapshots
                WHERE NOT EXISTS (
                    SELECT 1 FROM step_resolution_snapshots
                    WHERE step_resolution_snapshots.rule_snapshot_id =
                          rule_resolution_snapshots.id
                )
                """
            )
            # Worktree rows are durable lifecycle records and remain in the
            # database after managed removal. Clear both Session bindings
            # before deleting the Session so the restrictive foreign keys do
            # not leave a deleted Session pointing at a historical Worktree.
            connection.execute(
                "UPDATE sessions SET worktree_id = NULL, "
                "associated_worktree_id = NULL WHERE id = ?",
                (session_id,),
            )
            connection.execute(
                "DELETE FROM session_handoff_operations WHERE session_id = ?",
                (session_id,),
            )
            from eidos_runtime.persistence.sidebar import remove_sidebar_pin

            pin_events = remove_sidebar_pin(connection, "session", session_id)
            from eidos_runtime.persistence.automations import AutomationRepository
            AutomationRepository.pause_targets(connection, session_id=session_id)
            connection.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            return CommittedMutation(
                DeletedSession(deleted_session_id=session_id), pin_events
            )

        if transaction_connection is not None:
            return write(transaction_connection)
        return self._write_committed(
            write,
            operation_id=operation_id,
            operation_scope="session/delete",
            operation_request={"sessionId": session_id},
            serialize_value=deleted_session_to_legacy_dict,
            deserialize_value=deleted_session_from_legacy_dict,
        )

    @staticmethod
    def _assert_session_deletable(
        connection: sqlite3.Connection, session_id: str
    ) -> None:
        session = connection.execute(
            "SELECT id FROM sessions WHERE id = ?", (session_id,)
        ).fetchone()
        if session is None:
            raise ResourceNotFoundError("session not found")
        if connection.execute('SELECT 1 FROM agent_delegations WHERE child_session_id=? UNION ALL SELECT 1 FROM team_members WHERE session_id=?', (session_id, session_id)).fetchone():
            raise SessionActiveError("child sessions are managed by their parent")
        if connection.execute(
            "SELECT 1 FROM agent_delegations d JOIN runs p ON p.id=d.parent_run_id JOIN runs c ON c.session_id=d.child_session_id WHERE p.session_id=? AND c.status IN ('queued','running','waiting_approval','waiting_input','waiting_agents','finalizing') LIMIT 1",
            (session_id,),
        ).fetchone():
            raise SessionActiveError("session has an active child run")
        active = connection.execute(
            """
            SELECT 1 FROM runs
            WHERE session_id = ? AND status IN (
                'queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'
            ) LIMIT 1
            """,
            (session_id,),
        ).fetchone()
        if active is not None:
            raise SessionActiveError("session has an active run")

    def read_tool_text(
        self, session_id: str, tool_call_id: str, field: Literal["diff", "result", "content"],
        sha256: str, offset: int,
    ) -> ToolTextPage:
        if field not in {"diff", "result", "content"} or offset < 0:
            raise InvalidCursorError("invalid tool text page")
        if field == "content":
            with self.lock:
                row = self._connection().execute(
                    "SELECT content FROM items WHERE id=? AND session_id=? AND kind='assistant_message'",
                    (tool_call_id, session_id),
                ).fetchone()
            if row is None:
                from eidos_runtime.persistence.session_history import SessionHistoryRepository
                record = SessionHistoryRepository(self.database).item_record(session_id, tool_call_id)
                if record is None or record.item.kind != "assistant_message":
                    raise ResourceNotFoundError("assistant item not found in session")
                row = {"content": record.item.content}
        else:
            column = "approval_diff" if field == "diff" else "ui_result_json"
            with self.lock:
                row = self._connection().execute(
                    f"SELECT tool_calls.{column} AS content, tool_calls.result_json "
                    "FROM tool_calls JOIN items ON items.id = tool_calls.item_id "
                    "WHERE tool_calls.id = ? AND items.session_id = ?",
                    (tool_call_id, session_id),
                ).fetchone()
            if row is None:
                from eidos_runtime.persistence.session_history import SessionHistoryRepository
                historical = SessionHistoryRepository(self.database).tool_record(session_id, tool_call_id)
                if historical is None or historical.item.tool_call is None:
                    raise ResourceNotFoundError("tool call not found in session")
                tool = historical.item.tool_call
                row = {"content": tool.change_diff if field == "diff" else tool.result_json, "result_json": tool.result_json}
        content = row["content"]
        if content is None and field == "result":
            content = row["result_json"]
        if not isinstance(content, str):
            raise ResourceNotFoundError("tool text unavailable")
        # ponytail: hash the bounded text per page; index hashes only if reads become costly.
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
        if digest != sha256:
            raise InvalidCursorError("tool text changed; reload the session before reading")
        if offset > len(content):
            raise InvalidCursorError("tool text offset exceeds content")
        end = min(len(content), offset + TOOL_TEXT_PAGE_CHARACTERS)
        return ToolTextPage(content=content[offset:end], next_offset=end,
                            total_characters=len(content), sha256=digest)

    def read_tool_content(
        self, session_id: str, tool_call_id: str, index: int, offset: int, sha256: str | None,
    ) -> ToolContentChunk:
        """Read one saved image of a tool result in this Session; sources are never reopened."""
        from eidos_runtime.domain.tool_content import DISPLAY_IMAGE_MIMES, ToolBinaryContent
        from eidos_runtime.persistence.tool_content import ToolContentRepository

        if index < 0 or offset < 0:
            raise InvalidCursorError("invalid tool content cursor")
        with self.lock:
            row = self._connection().execute(
                "SELECT tool_calls.model_result_json FROM tool_calls JOIN items ON items.id = tool_calls.item_id "
                "WHERE tool_calls.id = ? AND items.session_id = ?",
                (tool_call_id, session_id),
            ).fetchone()
        stored = row["model_result_json"] if row is not None else None
        if row is None:
            from eidos_runtime.persistence.session_history import SessionHistoryRepository
            historical = SessionHistoryRepository(self.database).tool_record(session_id, tool_call_id)
            if historical is None:
                raise ResourceNotFoundError("tool call not found in session")
            stored = historical.model_result_json
        try:
            reference = json.loads(stored).get("modelContentSnapshot") if stored else None
        except ValueError:
            reference = None
        if not isinstance(reference, str):
            raise ResourceNotFoundError("tool content unavailable")
        from eidos_runtime.db.json_blobs import JsonBlobReference

        blob = JsonBlobReference.from_json(reference)
        if blob is None:
            raise ResourceNotFoundError("tool content unavailable")
        digest = blob.sha256
        if sha256 is not None and digest != sha256:
            raise InvalidCursorError("tool content changed; reload the session before reading")
        from eidos_runtime.db.json_blobs import JsonBlobCorruptionError

        try:
            snapshot = ToolContentRepository(self.database).read(reference)
        except (JsonBlobCorruptionError, ValueError):
            raise ResourceNotFoundError("tool content unavailable") from None
        if index >= len(snapshot.items):
            raise ResourceNotFoundError("tool content unavailable")
        item = snapshot.items[index]
        if not isinstance(item, ToolBinaryContent) or item.mime not in DISPLAY_IMAGE_MIMES:
            raise ResourceNotFoundError("tool content unavailable")
        data = base64.b64decode(item.data)
        if offset > len(data):
            raise InvalidCursorError("tool content offset exceeds content")
        end = min(len(data), offset + TOOL_CONTENT_CHUNK_BYTES)
        return ToolContentChunk(
            data=base64.b64encode(data[offset:end]).decode("ascii"), mime_type=item.mime,
            size_bytes=len(data), next_offset=end, complete=end == len(data), sha256=digest,
        )

    def read_session_snapshot(
        self,
        session_id: str,
        *,
        item_limit: int = 200,
        before_item_id: str | None = None,
    ) -> dict[str, object]:
        # One read-only snapshot: a Session switch never waits for the writer
        # lock, and every section of the response comes from the same commit.
        with self.database.read_scope():
            return self._read_session_snapshot(
                session_id, item_limit=item_limit, before_item_id=before_item_id
            )

    def _read_session_snapshot(
        self,
        session_id: str,
        *,
        item_limit: int,
        before_item_id: str | None,
    ) -> dict[str, object]:
        with self.lock:
            connection = self._connection()
            session_row = connection.execute(
                SESSION_SELECT + " WHERE s.id = ?", (session_id,)
            ).fetchone()
            if session_row is None:
                raise ResourceNotFoundError("session not found")
            before_sequence: int | None = None
            before_timestamp: int | None = None
            from eidos_runtime.persistence.session_history import SessionHistoryRepository
            history = SessionHistoryRepository(self.database)
            inherited_cursor = before_item_id is not None and connection.execute(
                "SELECT 1 FROM session_history_entries WHERE session_id=? AND item_id=?",
                (session_id, before_item_id),
            ).fetchone() is not None
            if inherited_cursor:
                before_sequence = 0
            elif before_item_id is not None:
                before_row = connection.execute(
                    """
                    SELECT creation_seq,created_at FROM items
                    WHERE id = ? AND session_id = ?
                    """,
                    (before_item_id, session_id),
                ).fetchone()
                if before_row is None:
                    raise ResourceNotFoundError("item not found")
                before_sequence = before_row["creation_seq"]
                before_timestamp = before_row["created_at"]
            run_rows = connection.execute(
                """
                SELECT * FROM runs WHERE session_id = ?
                ORDER BY creation_seq DESC LIMIT 100
                """,
                (session_id,),
            ).fetchall()
            item_sql = "SELECT * FROM items WHERE session_id = ?"
            item_parameters: list[object] = [session_id]
            if before_sequence is not None:
                item_sql += " AND creation_seq < ?"
                item_parameters.append(before_sequence)
            item_sql += " ORDER BY creation_seq DESC LIMIT ?"
            item_parameters.append(item_limit + 1)
            item_rows = connection.execute(item_sql, item_parameters).fetchall()
            known_run_ids = {row["id"] for row in run_rows}
            missing_run_ids = sorted(
                {row["run_id"] for row in item_rows[:item_limit]} - known_run_ids
            )
            if missing_run_ids:
                placeholders = ",".join("?" for _ in missing_run_ids)
                run_rows.extend(
                    connection.execute(
                        f"SELECT * FROM runs WHERE session_id = ? AND id IN ({placeholders})",
                        [session_id, *missing_run_ids],
                    ).fetchall()
                )
            tool_rows: list[sqlite3.Row] = []
            reviews_by_item: dict[str, str] = {}
            if item_rows:
                placeholders = ",".join("?" for _ in item_rows)
                item_ids = [row["id"] for row in item_rows]
                tool_rows = connection.execute(
                    f"SELECT * FROM tool_calls WHERE item_id IN ({placeholders})",
                    item_ids,
                ).fetchall()
                review_rows = connection.execute(
                    f"""
                    SELECT item_id, review_json FROM approvals
                    WHERE item_id IN ({placeholders}) AND review_json IS NOT NULL
                    ORDER BY COALESCE(decided_at, created_at) ASC, id ASC
                    """,
                    item_ids,
                ).fetchall()
                reviews_by_item = {
                    review_row["item_id"]: review_row["review_json"]
                    for review_row in review_rows
                    if isinstance(review_row["review_json"], str)
                }
            through_event_id = connection.execute(
                "SELECT COALESCE(MAX(id), 0) FROM events WHERE session_id = ?",
                (session_id,),
            ).fetchone()[0]
            declared_outputs = (
                _read_declared_outputs(connection, session_id)
                if before_item_id is None
                else []
            )
        session = session_to_legacy_dict(session_from_row(session_row))
        from eidos_runtime.persistence.automations import AutomationRepository
        automation_origins = AutomationRepository(self.database).origins_for_runs([row["id"] for row in run_rows])
        from eidos_runtime.persistence.channels import ChannelRepository
        channel_origins = ChannelRepository(self.database).origins_for_runs([row["id"] for row in run_rows])
        from eidos_runtime.persistence.goals import GoalRepository
        goal_origins = GoalRepository(self.database).origins_for_runs([row["id"] for row in run_rows])
        from eidos_runtime.persistence.teams import TeamRepository
        team_origins = TeamRepository(self.database).origins_for_runs([row["id"] for row in run_rows])
        # The tray describes the latest started Run; older pages do not repeat it.
        from eidos_runtime.persistence.todos import TodoRepository
        current_todo_list = (
            TodoRepository(self.database).current_for_session(session_id)
            if before_item_id is None else None
        )
        selected_runs = [
            _run_from_row(row, include_user_input=False, automation_origin=automation_origins.get(row["id"]), channel_origin=channel_origins.get(row["id"]), goal_origin=goal_origins.get(row["id"]), team_origin=team_origins.get(row["id"]))
            for row in reversed(run_rows)
            if row["id"] in known_run_ids
        ]
        remaining_runs = {
            row["id"]: _run_from_row(row, include_user_input=False, automation_origin=automation_origins.get(row["id"]), channel_origin=channel_origins.get(row["id"]), goal_origin=goal_origins.get(row["id"]), team_origin=team_origins.get(row["id"]))
            for row in run_rows
            if row["id"] not in known_run_ids
        }
        from eidos_runtime.persistence.hooks import HookRepository
        hook_repository = HookRepository(self.database)
        for run in (*selected_runs, *remaining_runs.values()):
            activity = hook_repository.activities(run_id=str(run["id"]), limit=8, previews=False).items
            if activity:
                run["hookActivity"] = [entry.to_wire_dict() for entry in activity]
        run_order = {row["id"]: row["creation_seq"] for row in run_rows}
        tools_by_item = {row["item_id"]: row for row in tool_rows}
        has_more = len(item_rows) > item_limit
        selected_items: list[dict[str, object]] = []
        selected_bytes = _json_bytes(session) + _json_bytes(selected_runs) + 1024
        for row in item_rows[:item_limit]:
            item = _snapshot_item(
                row,
                tools_by_item.get(row["id"]),
                reviews_by_item.get(row["id"]),
            )
            run = remaining_runs.get(row["run_id"])
            item_bytes = _json_bytes(item) + (_json_bytes(run) if run else 0)
            if selected_bytes + item_bytes > MAX_SNAPSHOT_BYTES:
                has_more = True
                break
            if run:
                selected_runs.append(run)
                del remaining_runs[row["run_id"]]
            selected_items.append(item)
            selected_bytes += item_bytes
        selected_items.reverse()
        selected_runs.sort(key=lambda run: run_order[run["id"]])
        snapshot: dict[str, object] = {
            "session": session,
            "runs": selected_runs,
            "items": selected_items,
            # Keep the wire field; session display does not need execution snapshots.
            "stepResolutions": [],
            "throughEventId": through_event_id,
        }
        if declared_outputs:
            snapshot["declaredOutputs"] = declared_outputs
        if current_todo_list is not None:
            snapshot["currentTodoList"] = current_todo_list.to_wire_dict()
        if has_more and selected_items:
            snapshot["previousItemId"] = selected_items[0]["id"]
        if not has_more:
            history_page = history.page(
                session_id, limit=max(0, item_limit - len(selected_items)),
                before_item_id=before_item_id if inherited_cursor else None,
                byte_budget=max(0, MAX_SNAPSHOT_BYTES - _json_bytes(snapshot)),
            )
            if history_page.records:
                snapshot["inheritedHistory"] = [history.view(record) for record in history_page.records]
            if history_page.previous_item_id:
                snapshot["previousItemId"] = history_page.previous_item_id
            elif not history_page.records and selected_items:
                with self.lock:
                    has_history_entries = (
                        self._connection()
                        .execute(
                            "SELECT 1 FROM session_history_entries WHERE session_id=? LIMIT 1",
                            (session_id,),
                        )
                        .fetchone()
                        is not None
                    )
                if has_history_entries:
                    snapshot["previousItemId"] = selected_items[0]["id"]
        if selected_items:
            from eidos_runtime.persistence.context_management import ContextManagementRepository
            activities = ContextManagementRepository(self.database).activities(
                session_id, tuple(dict.fromkeys(str(item["runId"]) for item in selected_items)),
                through_event_id=through_event_id,
                since=min(int(item["createdAt"]) for item in selected_items),
                before=before_timestamp, byte_budget=max(0, MAX_SNAPSHOT_BYTES - _json_bytes(snapshot) - 64),
            )
            if activities:
                snapshot["contextCompactions"] = [activity.to_wire_dict() for activity in activities]
            from eidos_runtime.persistence.model_retries import ModelRetryRepository
            retries = ModelRetryRepository(self.database).activities(
                session_id, tuple(dict.fromkeys(str(item["runId"]) for item in selected_items)),
                through_event_id=through_event_id,
                since=min(int(item["createdAt"]) for item in selected_items),
                before=before_timestamp, byte_budget=max(0, MAX_SNAPSHOT_BYTES - _json_bytes(snapshot) - 64),
            )
            if retries:
                snapshot["modelRetries"] = [activity.to_wire_dict(exclude_none=True) for activity in retries]
        return snapshot

    def list_events(
        self, session_id: str, *, after_event_id: int, limit: int = 200
    ) -> dict[str, object]:
        if after_event_id < 0 or not 1 <= limit <= 500:
            raise ValueError("invalid event cursor")
        with self.database.read_scope(), self.lock:
            rows = self._connection().execute(
                """
                SELECT * FROM events
                WHERE session_id = ? AND id > ?
                ORDER BY id ASC LIMIT ?
                """,
                (session_id, after_event_id, limit + 1),
            ).fetchall()
        events = [event for row in rows[:limit] if (event := event_from_row(row)) is not None]
        return {
            "items": events,
            "hasMore": len(rows) > limit,
            "throughEventId": rows[min(len(rows), limit) - 1]["id"] if rows else after_event_id,
        }


def _collect_declared_batch(
    latest: dict[tuple[str, str], dict[str, object]],
    *,
    item_id: str,
    run_id: str,
    provenance_raw: object,
    result_raw: object,
) -> None:
    if isinstance(provenance_raw, str):
        try:
            provenance_raw = json.loads(provenance_raw)
        except ValueError:
            return
    if (
        not isinstance(provenance_raw, dict)
        or provenance_raw.get("kind") != "builtin"
        or provenance_raw.get("sourceId") != "eidos.declare-outputs"
    ):
        return
    if isinstance(result_raw, str):
        try:
            result_raw = json.loads(result_raw)
        except ValueError:
            return
    if (
        not isinstance(result_raw, dict)
        or result_raw.get("outcome") != "success"
        or result_raw.get("code") != "ok"
        or result_raw.get("reconciliationRequired") is True
    ):
        return
    data = result_raw.get("data")
    if not isinstance(data, dict):
        return
    execution_root = data.get("executionRoot")
    outputs = data.get("outputs")
    if (
        not isinstance(execution_root, str)
        or not (execution_root.startswith("/") or _DRIVE_ABS_RE.match(execution_root))
        or len(execution_root) > 4096
        or not isinstance(outputs, list)
        or not (1 <= len(outputs) <= 20)
    ):
        return
    batch: list[dict[str, object]] = []
    for entry in outputs:
        if not isinstance(entry, dict):
            return
        output_path = entry.get("path")
        version = entry.get("version")
        size_bytes = entry.get("sizeBytes")
        title = entry.get("title")
        if (
            not isinstance(output_path, str)
            or not output_path
            or len(output_path) > 512
            or _CTRL_OR_BACKSLASH_RE.search(output_path) is not None
            or any(part in {"", ".", ".."} for part in output_path.split("/"))
            or not isinstance(version, str)
            or _HEX64_RE.match(version) is None
            or isinstance(size_bytes, bool)
            or not isinstance(size_bytes, int)
            or not (0 <= size_bytes <= 9_007_199_254_740_991)
        ):
            return
        if title is not None and (
            not isinstance(title, str) or not title.strip() or len(title) > 120
        ):
            return
        item: dict[str, object] = {
            "path": output_path,
            "executionRoot": execution_root,
            "version": version,
            "sizeBytes": size_bytes,
            "runId": run_id,
            "itemId": item_id,
        }
        if title is not None:
            item["title"] = title
        batch.append(item)
    for item in batch:
        latest[(str(item["executionRoot"]), str(item["path"]))] = item


def _read_declared_outputs(
    connection: sqlite3.Connection,
    session_id: str,
) -> list[dict[str, object]]:
    latest: dict[tuple[str, str], dict[str, object]] = {}
    has_history = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_history_entries'"
    ).fetchone() is not None
    if has_history:
        history_rows = connection.execute(
            """
            SELECT item_id, run_id, record_json
            FROM session_history_entries
            WHERE session_id = ?
              AND json_extract(record_json, '$.item.status') = 'completed'
              AND json_extract(record_json, '$.item.toolCall.toolName') = 'declare_outputs'
              AND json_extract(record_json, '$.item.toolCall.status') = 'completed'
            ORDER BY sequence ASC
            """,
            (session_id,),
        ).fetchall()
        for row in history_rows:
            try:
                record = json.loads(row["record_json"])
            except ValueError:
                continue
            item_obj = record.get("item") if isinstance(record, dict) else None
            tool_call = item_obj.get("toolCall") if isinstance(item_obj, dict) else None
            if not isinstance(tool_call, dict):
                continue
            _collect_declared_batch(
                latest,
                item_id=str(row["item_id"]),
                run_id=str(row["run_id"]),
                provenance_raw=tool_call.get("provenance"),
                result_raw=tool_call.get("resultJson"),
            )
    rows = connection.execute(
        """
        SELECT i.id AS item_id, i.run_id AS run_id,
               tc.provenance_json,
               COALESCE(tc.ui_result_json, tc.result_json) AS result_json
        FROM items i
        JOIN tool_calls tc ON tc.item_id = i.id
        WHERE i.session_id = ?
          AND i.status = 'completed'
          AND tc.tool_name = 'declare_outputs'
          AND tc.status = 'completed'
        ORDER BY i.creation_seq ASC
        """,
        (session_id,),
    ).fetchall()
    for row in rows:
        _collect_declared_batch(
            latest,
            item_id=str(row["item_id"]),
            run_id=str(row["run_id"]),
            provenance_raw=row["provenance_json"],
            result_raw=row["result_json"],
        )
    values = list(latest.values())
    if len(values) > MAX_DECLARED_OUTPUT_SUMMARIES:
        values = values[-MAX_DECLARED_OUTPUT_SUMMARIES:]
    return values


def _canonical_workspace(value: str) -> Path:
    if not value or len(value) > 4096:
        raise WorkspaceBoundaryError("workspace path is invalid")
    path = Path(value)
    if not path.is_absolute() or path.is_symlink() or not path.is_dir():
        raise WorkspaceBoundaryError("workspace must be an existing absolute directory")
    return path.resolve()

def _encode_cursor(key: str, offset: int) -> str:
    payload = SESSION_CURSOR_PREFIX + json.dumps({"order": key, "offset": offset}, separators=(",", ":"))
    return base64.urlsafe_b64encode(payload.encode("ascii")).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str) -> tuple[str, int]:
    if not cursor or len(cursor) > 512:
        raise InvalidCursorError("cursor is invalid")
    try:
        padding = "=" * (-len(cursor) % 4)
        decoded = base64.b64decode(cursor + padding, altchars=b"-_", validate=True).decode("ascii")
        if not decoded.startswith(SESSION_CURSOR_PREFIX):
            raise ValueError
        state = json.loads(decoded.removeprefix(SESSION_CURSOR_PREFIX))
        if (
            not isinstance(state, dict)
            or set(state) != {"order", "offset"}
            or not isinstance(state["order"], str)
            or not _HEX64_RE.fullmatch(state["order"])
            or type(state["offset"]) is not int
            or state["offset"] <= 0
        ):
            raise ValueError
        return state["order"], state["offset"]
    except (UnicodeDecodeError, ValueError):
        raise InvalidCursorError("cursor is invalid") from None
