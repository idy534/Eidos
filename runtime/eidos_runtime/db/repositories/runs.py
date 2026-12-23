from __future__ import annotations

from eidos_runtime.domain.run_termination import RunTermination

from eidos_runtime.domain.collaboration import MAX_ACTIVE_AGENTS

from eidos_runtime.domain.agents import AgentCatalogSnapshot
from eidos_runtime.persistence.agent_catalog import AgentSnapshotRepository
from eidos_runtime.domain.input_reference import InputReference
from eidos_runtime.domain.personalization import PersonalizationSettings
from eidos_runtime.persistence.personalization import PersonalizationRepository

import json
from pathlib import Path
import sqlite3
import uuid

from eidos_runtime.domain.approval_policy import ApprovalMode
from eidos_runtime.domain.tool import Approval
from eidos_runtime.persistence.mappers.runtime import approval_from_row
from eidos_runtime.db.database import (
    CommittedMutation,
    Repository,
    WorkspaceIdentity,
    now_ms as _now_ms,
)
from eidos_runtime.db.errors import (
    ActiveRunError,
    InvalidRunStateError,
    ResourceNotFoundError,
    StorageError,
    WorkspaceBoundaryError,
    WorkspaceIdentityChangedError,
)
from eidos_runtime.db.events import append_event, event_from_row
from eidos_runtime.db.mappers import (
    _bounded_canonical_json,
    _item_from_row,
    _run_from_row,
)
from eidos_runtime.db.transitions import (
    settle_run_children,
    transition_run,
    transition_segments,
)
from eidos_runtime.model.client import ModelProfileSnapshot
from eidos_runtime.sandbox.permissions import AdditionalPermissionProfile
from eidos_runtime.model.config import (
    DEFAULT_MODEL_ID,
    SUPPORTED_MODELS,
    default_profile_snapshot,
)
from eidos_runtime.runtime.state_machine import (
    EventType,
    RunStatus,
    SegmentStatus,
    ensure_transition,
)
from eidos_runtime.runtime.resolution import (
    RunResolutionSnapshot,
    WorkspaceIdentitySnapshot,
    canonical_json,
    create_run_resolution_snapshot,
)
from eidos_runtime.db.repositories.workspace import execution_workspace_for_session

EMPTY_EXTENSION_SNAPSHOT = {
    "schemaVersion": 1,
    "extensionContractVersion": 1,
    "plugins": [],
    "skillCatalogHash": "0" * 64,
    "mcpConfigHash": "0" * 64,
}


def _finalization_attempt(row: sqlite3.Row) -> dict[str, object]:
    return {
        "id": row["id"],
        "runId": row["run_id"],
        "stepId": row["step_id"],
        "status": row["status"],
        "startedAt": row["started_at"],
        "completedAt": row["completed_at"],
        "errorCode": row["error_code"],
        "errorMessage": row["error_message"],
        "modelId": row["model_id"],
        "outputItemId": row["output_item_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


class RunRepository(Repository):
    def has_active_run_for_workspace(self, workspace_root: str) -> bool:
        """Read the run-admission fact for Sessions sharing one local root."""

        with self.lock:
            row = self._connection().execute(
                """
                SELECT 1 FROM runs r
                JOIN sessions s ON s.id = r.session_id
                JOIN run_resolution_snapshots snap ON snap.run_id=r.id
                WHERE (json_extract(snap.snapshot_json,'$.workspace_identity.path') = ?
                    OR substr(json_extract(snap.snapshot_json,'$.workspace_identity.path'),1,length(?)+1)=?||'/'
                    OR EXISTS (SELECT 1 FROM json_each(snap.snapshot_json,'$.workspace_identity.additional_roots') root
                        WHERE json_extract(root.value,'$.path')=? OR substr(json_extract(root.value,'$.path'),1,length(?)+1)=?||'/'))
                  AND r.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
                LIMIT 1
                """,
                (workspace_root,) * 6,
            ).fetchone()
        return row is not None

    def has_active_run_for_worktree(self, worktree_id: str) -> bool:
        """Read the run-admission fact for one Worktree."""

        with self.lock:
            row = self._connection().execute(
                """
                SELECT 1 FROM runs r
                JOIN sessions s ON s.id = r.session_id
                WHERE (s.worktree_id = ? OR s.associated_worktree_id = ?)
                  AND r.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
                LIMIT 1
                """,
                (worktree_id, worktree_id),
            ).fetchone()
        return row is not None

    def create_run(
        self,
        session_id: str,
        user_input: str,
        references: list[InputReference] | None = None,
        *,
        operation_id: str | None = None,
        queued: bool = False,
        session_title: str | None = None,
        model_id: str = DEFAULT_MODEL_ID,
        model_profile: ModelProfileSnapshot | None = None,
        approval_mode: ApprovalMode = "manual",
        interactive_web: bool = False,
        work_mode: str = "execute",
        plan_id: str | None = None,
        plan_revision: int | None = None,
        extension_snapshot: dict[str, object] | None = None,
        agent_catalog: AgentCatalogSnapshot | None = None,
        expected_workspace_identity: WorkspaceIdentity | None = None,
        run_id: str | None = None,
        item_id: str | None = None,
        transaction_connection: sqlite3.Connection | None = None,
        regenerate_source_run_id: str | None = None,
        personalization: PersonalizationSettings | None = None,
        channel_context: bool = False,
        internal_input: bool = False,
    ) -> tuple[dict[str, object], dict[str, object]]:
        references = references or []
        references_json = json.dumps([value.to_wire_dict() for value in references], ensure_ascii=False)
        if session_title is not None and (
            not session_title
            or len(session_title) > 60
            or len(session_title.encode("utf-8")) > 120
        ):
            raise ValueError("session title is invalid")
        if model_profile is None and model_id not in SUPPORTED_MODELS:
            raise ValueError("model is unsupported")
        profile = model_profile or default_profile_snapshot(model_id)
        if (
            profile.model_id != model_id
        ):
            raise ValueError("model profile does not match run")
        model_profile_json = profile.model_dump_json()
        extension_snapshot_json = _bounded_canonical_json(
            extension_snapshot or EMPTY_EXTENSION_SNAPSHOT,
            code="extension_snapshot_invalid",
        )
        run_id = run_id or str(uuid.uuid4())
        item_id = item_id or str(uuid.uuid4())
        now = _now_ms()
        def write(
            connection: sqlite3.Connection,
        ) -> dict[str, object]:
            session = connection.execute(
                """
                SELECT id, workspace_root, title, remote_connection_id,
                       NOT EXISTS (
                           SELECT 1 FROM projects p
                           WHERE p.id = sessions.project_id OR (sessions.project_id IS NULL AND p.workspace_root = sessions.workspace_root)
                       ) AS projectless
                FROM sessions WHERE id = ?
                """,
                (session_id,),
            ).fetchone()
            if session is None:
                raise ResourceNotFoundError("session not found")
            if self._workspace_overlaps_data(
                Path(session["workspace_root"]),
            ):
                raise WorkspaceBoundaryError("workspace overlaps runtime data")
            execution_workspace = execution_workspace_for_session(
                connection, session_id
            )
            if (
                expected_workspace_identity is not None
                and execution_workspace != expected_workspace_identity
            ):
                raise WorkspaceIdentityChangedError("workspace_identity_changed")
            if expected_workspace_identity is not None:
                from eidos_runtime.workspace.reader import WorkspaceReader, WorkspacePathError
                try:
                    for root in (execution_workspace, *execution_workspace.additional_roots):
                        with WorkspaceReader(root):
                            pass
                except WorkspacePathError as error:
                    raise WorkspaceIdentityChangedError(error.code) from error
            if session["title"] is None and session_title is not None:
                connection.execute(
                    "UPDATE sessions SET title = ? WHERE id = ?",
                    (session_title, session_id),
                )
                append_event(
                    connection,
                    EventType.SESSION_TITLE_UPDATED,
                    now,
                    {"title": session_title},
                    session_id=session_id,
                )
            status = "queued" if queued else "running"
            started_at = None if queued else now
            if regenerate_source_run_id is not None:
                from eidos_runtime.persistence.response_actions import ResponseActionRepository
                source = ResponseActionRepository.validate_revision_source_in(connection, regenerate_source_run_id)
                if source["sessionId"] != session_id:
                    raise InvalidRunStateError("revision runs must share a session")
            try:
                connection.execute(
                    """
                    INSERT INTO runs (
                        id, session_id, user_input, model_id, model_profile_json, approval_mode,
                        status, enqueued_at,
                        extension_snapshot_json, created_at, started_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id, session_id, user_input, model_id,
                        model_profile_json, approval_mode,
                        status,
                        now if queued else None, extension_snapshot_json,
                        now, started_at, now,
                    ),
                )
            except sqlite3.IntegrityError as error:
                if "one_active_run" in str(error) or "UNIQUE constraint failed" in str(error):
                    raise ActiveRunError("another run is active") from None
                raise
            from eidos_runtime.persistence.web_search import WebSearchRepository
            WebSearchRepository.freeze(connection, run_id)
            if agent_catalog is not None:
                snapshots = AgentSnapshotRepository(self.database)
                snapshots.insert(connection, run_id, snapshots.encode(agent_catalog))
            connection.execute('UPDATE runs SET work_mode = ? WHERE id = ?', (work_mode, run_id))
            if regenerate_source_run_id is not None:
                connection.execute(
                    "INSERT INTO run_revisions(run_id,source_run_id,revision_kind,created_at) VALUES(?,?,'regenerate',?)",
                    (run_id, regenerate_source_run_id, now),
                )
                connection.execute(
                    "INSERT INTO automation_run_origins(run_id,origin_json) SELECT ?,origin_json FROM automation_run_origins WHERE run_id=?",
                    (run_id, regenerate_source_run_id),
                )
                connection.execute("INSERT INTO channel_run_origins SELECT ?,origin_json FROM channel_run_origins WHERE run_id=?", (run_id, regenerate_source_run_id))
                from eidos_runtime.memory.lifecycle import invalidate_source
                invalidate_source(connection, session_id, reason="revision", run_id=regenerate_source_run_id)
            from eidos_runtime.persistence.planning import PlanningRepository
            PlanningRepository.bind_run(connection, run_id=run_id, session_id=session_id,
                work_mode=work_mode, plan_id=plan_id, plan_revision=plan_revision)
            personal_settings = personalization if personalization is not None else PersonalizationRepository(self.database).read()
            channel_bound = connection.execute(
                "SELECT 1 FROM channel_run_origins WHERE run_id=? "
                "UNION ALL SELECT 1 FROM channel_sessions WHERE session_id=? LIMIT 1",
                (run_id, session_id),
            ).fetchone() is not None
            if channel_context or channel_bound:
                personal_settings = personal_settings.for_channel()
            # Only direct user runs get the public-page preference. Do not widen
            # scheduled, channel, remote or agent-initiated work by inheritance.
            web_access = None
            public_pages = interactive_web
            if regenerate_source_run_id is not None:
                # The same request keeps its own access. A scheduled or channel Run had none.
                public_pages = connection.execute(
                    "SELECT 1 FROM run_resolution_snapshots WHERE run_id=? AND json_type("
                    "json_extract(snapshot_json,'$.sandbox_policy_json'),'$.webAccess') IS NOT NULL",
                    (regenerate_source_run_id,),
                ).fetchone() is not None
            if public_pages and not (channel_context or channel_bound or internal_input or session["remote_connection_id"]):
                web_access = WebSearchRepository.read_in(connection).web_access.to_wire_dict()
            run_resolution = create_run_resolution_snapshot(
                web_access=web_access,
                run_id=run_id,
                model_profile=profile,
                approval_mode=approval_mode,
                personalization=personal_settings,
                extension_snapshot=json.loads(extension_snapshot_json),
                workspace_identity=WorkspaceIdentitySnapshot(
                    root_id=execution_workspace.root_id or None,
                    additional_roots=tuple(WorkspaceIdentitySnapshot(
                        root_id=root.root_id or None, path=str(root.path), device=root.device,
                        inode=root.inode, owner=root.owner, git_dir=str(root.git_dir) if root.git_dir else None,
                        git_common_dir=str(root.git_common_dir) if root.git_common_dir else None,
                        git_dir_identity=root.git_dir_identity,
                        git_common_identity=root.git_common_identity,
                    ) for root in execution_workspace.additional_roots) or None,
                    path=str(execution_workspace.path),
                    device=execution_workspace.device,
                    inode=execution_workspace.inode,
                    owner=execution_workspace.owner,
                    git_dir=(
                        str(execution_workspace.git_dir)
                        if execution_workspace.git_dir is not None
                        else None
                    ),
                    git_common_dir=(
                        str(execution_workspace.git_common_dir)
                        if execution_workspace.git_common_dir is not None
                        else None
                    ),
                    git_dir_identity=execution_workspace.git_dir_identity,
                    git_common_identity=execution_workspace.git_common_identity,
                ),
                data_directory=self.database.data_directory,
                created_at=now,
            )
            connection.execute(
                """
                INSERT INTO run_resolution_snapshots (
                    id, run_id, snapshot_hash, snapshot_json, created_at
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (
                    run_resolution.id,
                    run_id,
                    run_resolution.snapshot_hash,
                    canonical_json(run_resolution.model_dump(mode="json")),
                    now,
                ),
            )
            if not internal_input:
                connection.execute(
                """
                INSERT INTO items (
                    id, session_id, run_id, ordinal, kind, status,
                    content, created_at, completed_at, input_references_json
                ) VALUES (?, ?, ?, 1, 'user_message', 'completed', ?, ?, ?, ?)
                """,
                (item_id, session_id, run_id, user_input, now, now, references_json),
            )
            connection.execute(
                "UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?",
                (now, session_id),
            )
            run = _run_from_row(connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone())
            if work_mode == "plan":
                from eidos_runtime.persistence.goals import pause_goal_for_plan
                pause_goal_for_plan(connection, session_id, run_id)
            append_event(
                connection,
                EventType.RUN_CREATED,
                now,
                {"run": {key: value for key, value in run.items() if key != "remoteModelId"}},
                session_id=session_id,
                run_id=run_id,
            )
            from eidos_runtime.persistence.personal import work_transition
            work_transition(connection, session_id, run_id, "created", now)
            if queued and connection.execute(
                "SELECT 1 FROM runs WHERE session_id = ? AND id != ? "
                "AND status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')",
                (session_id, run_id),
            ).fetchone() is not None:
                append_event(connection, EventType.RUN_QUEUE_CHANGED, now, {
                    "change": {
                        "kind": "updated", "sessionId": session_id, "runId": run_id,
                        "userInput": user_input, "updatedAt": now,
                    },
                }, session_id=session_id)
            item_row = connection.execute(
                "SELECT * FROM items WHERE id = ?", (item_id,)
            ).fetchone()
            return {"run": run, "item": _item_from_row(item_row, None) if item_row is not None else {}}
        if transaction_connection is not None:
            result = write(transaction_connection)
            return result["run"], result["item"]
        result = self._write(
            write,
            operation_id=operation_id,
            operation_scope="run/start",
            operation_request={
                **({"regenerateSourceRunId": regenerate_source_run_id} if regenerate_source_run_id is not None else {}),
                "sessionId": session_id,
                "userInput": user_input,
                "workMode": work_mode,
                "planId": plan_id,
                "planRevision": plan_revision,
                **({"references": [value.id for value in references]} if references else {}),
                "modelId": model_id,
                "reasoningSelection": profile.reasoning_selection,
                "extensionSnapshot": json.loads(extension_snapshot_json),
                **({"approvalMode": approval_mode} if approval_mode != "manual" else {}),
            },
        )
        return result["run"], result["item"]

    def enqueue_run(
        self,
        session_id: str,
        user_input: str,
        references: list[InputReference] | None = None,
        *,
        operation_id: str | None = None,
        session_title: str | None = None,
        model_id: str = DEFAULT_MODEL_ID,
        model_profile: ModelProfileSnapshot | None = None,
        approval_mode: ApprovalMode = "manual",
        interactive_web: bool = False,
        work_mode: str = "execute",
        plan_id: str | None = None,
        plan_revision: int | None = None,
        extension_snapshot: dict[str, object] | None = None,
        agent_catalog: AgentCatalogSnapshot | None = None,
        expected_workspace_identity: WorkspaceIdentity | None = None,
        run_id: str | None = None,
        item_id: str | None = None,
    ) -> tuple[dict[str, object], dict[str, object]]:
        return self.create_run(
            session_id,
            user_input,
            references=references,
            operation_id=operation_id,
            queued=True,
            session_title=session_title,
            model_id=model_id,
            model_profile=model_profile,
            approval_mode=approval_mode,
            interactive_web=interactive_web,
            work_mode=work_mode,
            plan_id=plan_id,
            plan_revision=plan_revision,
            extension_snapshot=extension_snapshot,
            agent_catalog=agent_catalog,
            expected_workspace_identity=expected_workspace_identity,
            run_id=run_id,
            item_id=item_id,
        )

    def claim_next_run_committed(
        self, excluded_run_ids: tuple[str, ...] = (),
    ) -> CommittedMutation[dict[str, object]] | None:
        segment_id = str(uuid.uuid4())
        with self.lock, self._connection() as connection:
            now = _now_ms()
            from eidos_runtime.persistence.teams import TeamRepository
            row = connection.execute(
                """
                SELECT queued.id FROM runs AS queued
                WHERE queued.status = 'queued'
                  AND queued.id NOT IN (SELECT value FROM json_each(?))
                  AND queued.cancel_requested_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM agent_delegations d JOIN runs parent ON parent.id=d.parent_run_id
                    WHERE d.child_session_id=queued.session_id AND (
                      parent.cancel_requested_at IS NOT NULL
                      OR parent.status NOT IN ('running','queued','waiting_agents','waiting_input','waiting_approval')
                      OR (SELECT COUNT(*) FROM agent_delegations peers JOIN runs busy ON busy.session_id=peers.child_session_id
                          WHERE peers.parent_run_id=d.parent_run_id AND busy.status IN ('running','finalizing')) >= ?
                    )
                  )
                  AND {team_clause}
                  AND NOT EXISTS (
                    SELECT 1 FROM runs AS active
                    WHERE active.session_id = queued.session_id
                      AND active.status IN (
                          'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'
                      )
                  )
                ORDER BY queued.enqueued_at ASC, queued.creation_seq ASC
                LIMIT 1
                """.replace("{team_clause}", TeamRepository.scheduling_clause()),
                (json.dumps(excluded_run_ids), MAX_ACTIVE_AGENTS),
            ).fetchone()
            if row is None:
                return None
            existing_segment = connection.execute(
                """
                SELECT id, status FROM execution_segments
                WHERE run_id = ? AND status IN ('queued', 'running')
                ORDER BY ordinal DESC LIMIT 1
                """,
                (row["id"],),
            ).fetchone()
            if existing_segment is None:
                ordinal = connection.execute(
                    "SELECT COUNT(*) + 1 FROM execution_segments WHERE run_id = ?",
                    (row["id"],),
                ).fetchone()[0]
                connection.execute(
                    """
                    INSERT INTO execution_segments (
                        id, run_id, ordinal, status, created_at, started_at
                    ) VALUES (?, ?, ?, 'running', ?, ?)
                    """,
                    (segment_id, row["id"], ordinal, now, now),
                )
            elif existing_segment["status"] == SegmentStatus.QUEUED.value:
                ensure_transition(SegmentStatus.QUEUED, SegmentStatus.RUNNING)
                connection.execute(
                    """
                    UPDATE execution_segments SET status = 'running',
                        started_at = COALESCE(started_at, ?)
                    WHERE id = ?
                    """,
                    (now, existing_segment["id"]),
                )
            run, event = transition_run(
                connection,
                str(row["id"]),
                frozenset({RunStatus.QUEUED}),
                RunStatus.RUNNING,
                "fifo_claim",
            )
        return CommittedMutation(run, (event,))

    def read_run(self, run_id: str) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        from eidos_runtime.persistence.automations import AutomationRepository
        from eidos_runtime.persistence.channels import ChannelRepository
        from eidos_runtime.persistence.goals import GoalRepository
        from eidos_runtime.persistence.teams import TeamRepository
        result = _run_from_row(row, channel_origin=ChannelRepository(self.database).origin(run_id), automation_origin=AutomationRepository(self.database).origin(run_id), goal_origin=GoalRepository(self.database).origins_for_runs([run_id]).get(run_id),
            team_origin=TeamRepository(self.database).origins_for_runs([run_id]).get(run_id))
        from eidos_runtime.persistence.hooks import HookRepository
        activity = HookRepository(self.database).activities(run_id=run_id, limit=8, previews=False).items
        if activity:
            result["hookActivity"] = [item.to_wire_dict() for item in activity]
        return result

    def read_run_extension_snapshot(self, run_id: str) -> dict[str, object]:
        """Internal immutable snapshot, including restart-only Skill metadata."""
        with self.lock:
            row = self._connection().execute(
                "SELECT extension_snapshot_json FROM runs WHERE id=?", (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        return json.loads(row['extension_snapshot_json'])

    def approval_user_evidence(self, run_id: str) -> tuple[str, ...]:
        with self.lock:
            rows = self._connection().execute(
                """SELECT substr(i.content, 1, 65537) AS content FROM items i
                   JOIN runs current ON current.id = ?
                   JOIN runs source ON source.id = i.run_id
                   WHERE i.session_id = current.session_id AND i.kind = 'user_message' AND i.status = 'completed'
                     AND NOT EXISTS (SELECT 1 FROM automation_run_origins a WHERE a.run_id=source.id)
                     AND NOT EXISTS (SELECT 1 FROM channel_run_origins c WHERE c.run_id=source.id)
                     AND source.creation_seq <= current.creation_seq
                   ORDER BY i.creation_seq DESC LIMIT 32""", (run_id,),
            ).fetchall()
        return tuple(str(row["content"] or "") for row in reversed(rows))

    def approval_pending_messages(self, run_id: str) -> tuple[str, ...]:
        """User messages accepted into this Run but not read by the model yet."""
        with self.lock:
            rows = self._connection().execute(
                "SELECT substr(content, 1, 65537) AS content FROM input_mailbox "
                "WHERE run_id = ? AND status = 'pending' ORDER BY creation_seq", (run_id,),
            ).fetchall()
        return tuple(str(row["content"] or "") for row in rows)

    def approval_observed_results(self, run_id: str, exclude_item_id: str) -> tuple[tuple[str, str, str], ...]:
        """This Run's completed tool results as the model saw them, newest first."""
        with self.lock:
            rows = self._connection().execute(
                """SELECT t.provider_call_id AS call_id, t.tool_name,
                          substr(COALESCE(t.model_result_json, t.result_json, ''), 1, 131072) AS result
                   FROM tool_calls t JOIN items i ON i.id = t.item_id
                   WHERE i.run_id = ? AND t.item_id != ? AND t.status = 'completed'
                   ORDER BY t.creation_seq DESC LIMIT 32""", (run_id, exclude_item_id),
            ).fetchall()
        return tuple((str(row["call_id"]), str(row["tool_name"]), str(row["result"] or "")) for row in rows)

    def read_resolution_snapshot(self, run_id: str) -> RunResolutionSnapshot:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT snapshot_json FROM run_resolution_snapshots
                WHERE run_id = ?
                """,
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run resolution snapshot not found")
        try:
            return RunResolutionSnapshot.model_validate_json(row["snapshot_json"])
        except (TypeError, ValueError):
            raise StorageError("run_resolution_snapshot_invalid") from None

    def read_model_profile(self, run_id: str) -> ModelProfileSnapshot:
        with self.lock:
            row = self._connection().execute(
                "SELECT model_profile_json FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        try:
            return ModelProfileSnapshot.model_validate_json(row["model_profile_json"])
        except (TypeError, ValueError):
            raise StorageError("model_profile_invalid") from None

    def read_runtime_start_event(self, run_id: str) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT * FROM events
                WHERE run_id = ? AND event_type IN ('run.created', 'run.status_changed')
                ORDER BY id DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
        event = event_from_row(row) if row is not None else None
        if event is None:
            raise ResourceNotFoundError("run start event not found")
        return event

    def effective_cwd_for_run(
        self,
        run_id: str,
        *,
        workspace_root: Path,
    ) -> Path:
        """Return the effective working directory for a run.

        Falls back to workspace_root when no effective_cwd has been set.
        Validates the stored cwd is within workspace_root; falls back if not.
        """
        with self.lock:
            row = self._connection().execute(
                """
                SELECT runs.effective_cwd, sessions.workspace_root
                FROM runs JOIN sessions ON runs.session_id = sessions.id
                WHERE runs.id = ?
                """,
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        raw_cwd: str | None = row["effective_cwd"]
        if raw_cwd is None:
            return workspace_root
        cwd = Path(raw_cwd)
        from eidos_runtime.db.repositories.workspace import execution_workspace_for_run
        with self.lock:
            workspace = execution_workspace_for_run(self._connection(), run_id)
        if any(cwd.resolve().is_relative_to(root.path) for root in (workspace, *workspace.additional_roots)):
            return cwd
        return workspace_root

    def clear_rejects(self, run_id: str) -> None:
        with self.lock, self._connection() as connection:
            connection.execute(
                "UPDATE runs SET consecutive_rejects = 0 WHERE id = ?",
                (run_id,),
            )

    def waiting_approval_run_ids(self) -> tuple[str, ...]:
        with self.lock:
            return tuple(row[0] for row in self._connection().execute(
                """
                SELECT waiting.id
                FROM runs AS waiting
                WHERE waiting.status = 'waiting_approval'
                  AND NOT EXISTS (
                      SELECT 1 FROM runs AS active
                      WHERE active.session_id = waiting.session_id
                        AND active.status IN ('running', 'finalizing')
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM runs AS earlier
                      WHERE earlier.session_id = waiting.session_id
                        AND earlier.status = 'waiting_approval'
                        AND earlier.creation_seq < waiting.creation_seq
                  )
                ORDER BY waiting.creation_seq
                """
            ))

    def rejected_approval(self, run_id: str, fingerprint: str) -> Approval | None:
        with self.lock:
            row = self._connection().execute(
                """SELECT * FROM approvals WHERE run_id = ? AND status = 'rejected'
                   AND json_extract(request_json, '$.permissionBlockFingerprint') = ?
                   ORDER BY creation_seq DESC LIMIT 1""", (run_id, fingerprint),
            ).fetchone()
        return approval_from_row(row) if row is not None else None

    def run_permission_grants(self, run_id: str) -> AdditionalPermissionProfile:
        from eidos_runtime.sandbox.permissions import merge_permissions

        granted = AdditionalPermissionProfile()
        with self.lock:
            connection = self._connection()
            parent = connection.execute(
                """SELECT d.parent_run_id FROM agent_delegations d
                   JOIN runs child ON child.session_id = d.child_session_id
                   WHERE child.id = ?""", (run_id,),
            ).fetchone()
            # Run-scoped grants remain bounded by the parent's active lifetime.
            # A child cannot request a grant, but can use one already approved
            # for the parent through the same effective permission checks.
            run_ids = [run_id, *((parent['parent_run_id'],) if parent else ())]
            # Team members use the Lead's active grants the same way, so the
            # user is not asked once per member for one approved scope.
            lead_ids = [row['id'] for row in connection.execute(
                """SELECT lead.id FROM runs member
                   JOIN team_members m ON m.session_id = member.session_id AND m.status = 'active'
                   JOIN teams t ON t.id = m.team_id AND t.status IN ('active', 'paused')
                   JOIN runs lead ON lead.session_id = t.lead_session_id
                   WHERE member.id = ?
                     AND lead.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')""",
                (run_id,),
            )]
            run_ids += lead_ids
            placeholders = ",".join("?" for _ in run_ids)
            # A high-risk grant was confirmed for the Lead only; members never
            # saw that decision, so they do not inherit it.
            # IN (NULL) would be NULL and drop every row; '' matches no Run id.
            lead_placeholders = ",".join("?" for _ in lead_ids) or "''"
            # Task-scoped approvals of commands, file writes and permission
            # requests all record the approved scope in `permissions`.
            rows = connection.execute(
                f"""SELECT a.request_json FROM approvals a JOIN runs r ON r.id = a.run_id
                   WHERE a.run_id IN ({placeholders}) AND a.status = 'approved'
                     AND r.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
                     AND json_extract(a.request_json, '$.grantScope') = 'run'
                     AND json_extract(a.request_json, '$.kind') IN ('permission_request', 'command_execution', 'file_change')
                     AND json_extract(a.request_json, '$.permissions') IS NOT NULL
                     AND NOT (a.run_id IN ({lead_placeholders})
                              AND json_extract(a.request_json, '$.requiresHumanConfirmation') IS 1)
                   ORDER BY a.creation_seq""", [*run_ids, *lead_ids],
            )
            for row in rows:
                profile = AdditionalPermissionProfile.model_validate_json(
                    json.dumps(json.loads(row['request_json'])['permissions'])
                )
                granted = merge_permissions(granted, profile)
        return granted

    def run_tool_granted(self, run_id: str, tool_name: str, content_hash: str) -> bool:
        """Whether the user approved this exact external tool for the active Run."""
        with self.lock:
            row = self._connection().execute(
                """SELECT 1 FROM approvals a JOIN runs r ON r.id = a.run_id
                   WHERE a.run_id = ? AND a.status = 'approved'
                     AND r.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
                     AND json_extract(a.request_json, '$.kind') = 'external_tool'
                     AND json_extract(a.request_json, '$.grantScope') = 'run'
                     AND json_extract(a.request_json, '$.toolName') = ?
                     AND json_extract(a.request_json, '$.provenance.contentHash') = ?
                   LIMIT 1""", (run_id, tool_name, content_hash),
            ).fetchone()
        return row is not None

    def run_network_host_granted(self, run_id: str, tool_name: str, host: str) -> bool:
        """Whether the user approved this tool's network reads of exactly this host for the active Run."""
        with self.lock:
            row = self._connection().execute(
                """SELECT 1 FROM approvals a JOIN runs r ON r.id = a.run_id
                   WHERE a.run_id = ? AND a.status = 'approved'
                     AND r.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
                     AND json_extract(a.request_json, '$.kind') = 'network_access'
                     AND json_extract(a.request_json, '$.grantScope') = 'run'
                     AND json_extract(a.request_json, '$.toolName') = ?
                     AND json_array_length(a.request_json, '$.hosts') = 1
                     AND json_extract(a.request_json, '$.hosts[0]') = ?
                     AND json_extract(a.request_json, '$.requiresHumanConfirmation') IS NOT 1
                   LIMIT 1""", (run_id, tool_name, host),
            ).fetchone()
        return row is not None

    def record_sensitive_tool_input(self, run_id: str) -> int:
        with self.lock, self._connection() as connection:
            connection.execute(
                """
                UPDATE runs SET consecutive_sensitive_tool_inputs =
                    consecutive_sensitive_tool_inputs + 1
                WHERE id = ? AND status = 'running'
                """,
                (run_id,),
            )
            row = connection.execute(
                "SELECT consecutive_sensitive_tool_inputs FROM runs WHERE id = ?",
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        return int(row["consecutive_sensitive_tool_inputs"])

    def clear_sensitive_tool_inputs(self, run_id: str) -> None:
        with self.lock, self._connection() as connection:
            connection.execute(
                "UPDATE runs SET consecutive_sensitive_tool_inputs = 0 WHERE id = ?",
                (run_id,),
            )

    def record_protocol_error(self, run_id: str) -> int:
        with self.lock, self._connection() as connection:
            updated = connection.execute(
                """
                UPDATE runs
                SET consecutive_protocol_errors = consecutive_protocol_errors + 1,
                    updated_at = ?
                WHERE id = ? AND status = 'running'
                """,
                (_now_ms(), run_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("run is not active")
            row = connection.execute(
                "SELECT consecutive_protocol_errors FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
        return row["consecutive_protocol_errors"]

    def clear_protocol_errors(self, run_id: str) -> None:
        with self.lock, self._connection() as connection:
            connection.execute(
                """
                UPDATE runs SET consecutive_protocol_errors = 0, updated_at = ?
                WHERE id = ? AND status = 'running'
                """,
                (_now_ms(), run_id),
            )

    def begin_finalization(self, run_id: str) -> dict[str, object]:
        return self.begin_finalization_committed(run_id).value

    def begin_finalization_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            run, event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.RUNNING}),
                RunStatus.FINALIZING,
                "run_limit",
            )
        return CommittedMutation(run, (event,))

    def begin_finalization_attempt_committed(
        self, run_id: str, *, model_id: str, stop_reason: str = "loop_guard",
    ) -> CommittedMutation[tuple[dict[str, object], dict[str, object]]]:
        attempt_id = str(uuid.uuid4())
        with self.lock, self._connection() as connection:
            run_row = connection.execute(
                "SELECT session_id, status FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if run_row is None:
                raise ResourceNotFoundError("run not found")
            if run_row["status"] != RunStatus.RUNNING.value:
                raise InvalidRunStateError("run status changed")
            now = _now_ms()
            connection.execute(
                """
                INSERT INTO finalization_attempts (
                    id, run_id, status, started_at, model_id, created_at, updated_at
                ) VALUES (?, ?, 'running', ?, ?, ?, ?)
                """,
                (attempt_id, run_id, now, model_id, now, now),
            )
            attempt_event = append_event(
                connection,
                EventType.FINALIZATION_STATUS_CHANGED,
                now,
                {
                    "entity_id": attempt_id,
                    "previous": "created",
                    "current": "running",
                    "reason": stop_reason,
                },
                session_id=run_row["session_id"],
                run_id=run_id,
            )
            run, run_event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.RUNNING}),
                RunStatus.FINALIZING,
                stop_reason,
            )
            attempt = _finalization_attempt(connection.execute(
                "SELECT * FROM finalization_attempts WHERE id = ?",
                (attempt_id,),
            ).fetchone())
        return CommittedMutation((attempt, run), (attempt_event, run_event))

    def read_finalization_attempts(
        self, run_id: str
    ) -> tuple[dict[str, object], ...]:
        with self.lock:
            rows = self._connection().execute(
                """
                SELECT * FROM finalization_attempts
                WHERE run_id = ? ORDER BY creation_seq
                """,
                (run_id,),
            ).fetchall()
        return tuple(_finalization_attempt(row) for row in rows)

    def stop_run_committed(
        self, run_id: str, reason: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            now = _now_ms()
            segment_events = transition_segments(
                connection,
                run_id,
                frozenset({SegmentStatus.RUNNING}),
                SegmentStatus.COMPLETED,
                now,
                "run_stopped",
            )
            run, event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.FINALIZING}),
                RunStatus.STOPPED,
                reason,
            )
        return CommittedMutation(run, (*segment_events, event))

    def complete_finalization_and_stop_committed(
        self,
        item_id: str | None,
        run_id: str,
        stop_reason: str,
        *,
        attempt_id: str | None = None,
        attempt_status: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> CommittedMutation[
        tuple[dict[str, object] | None, dict[str, object]]
    ]:
        with self.lock, self._connection() as connection:
            run_row = connection.execute(
                """
                SELECT session_id, status, reconciliation_required
                FROM runs WHERE id = ?
                """,
                (run_id,),
            ).fetchone()
            if run_row is None:
                raise ResourceNotFoundError("run not found")
            if run_row["status"] != RunStatus.FINALIZING.value:
                raise InvalidRunStateError("run status changed")
            terminal_status = RunStatus.STOPPED
            terminal_reason = stop_reason
            item: dict[str, object] | None = None
            item_event: dict[str, object] | None = None
            attempt_event: dict[str, object] | None = None
            now = _now_ms()
            if attempt_id is not None:
                if attempt_status not in {
                    "completed",
                    "timed_out",
                    "model_failed",
                    "sensitive_rejected",
                }:
                    raise ValueError("invalid finalization attempt status")
                updated = connection.execute(
                    """
                    UPDATE finalization_attempts
                    SET status = ?, completed_at = ?, error_code = ?,
                        error_message = ?, output_item_id = ?, updated_at = ?
                    WHERE id = ? AND run_id = ? AND status = 'running'
                    """,
                    (
                        attempt_status,
                        now,
                        error_code,
                        error_message,
                        item_id,
                        now,
                        attempt_id,
                        run_id,
                    ),
                )
                if updated.rowcount != 1:
                    raise InvalidRunStateError(
                        "finalization attempt is not active"
                    )
                attempt_event = append_event(
                    connection,
                    EventType.FINALIZATION_STATUS_CHANGED,
                    now,
                    {
                        "entity_id": attempt_id,
                        "previous": "running",
                        "current": attempt_status,
                        "reason": error_code,
                    },
                    session_id=run_row["session_id"],
                    run_id=run_id,
                )
            if item_id is not None:
                item_row = connection.execute(
                    """
                    SELECT * FROM items
                    WHERE id = ? AND run_id = ? AND kind = 'assistant_message'
                      AND model_step_index IS NULL AND status = 'in_progress'
                    """,
                    (item_id, run_id),
                ).fetchone()
                if item_row is None:
                    raise InvalidRunStateError("finalization item is not active")
                updated = connection.execute(
                    """
                    UPDATE items SET status = 'completed', completed_at = ?
                    WHERE id = ? AND run_id = ? AND status = 'in_progress'
                    """,
                    (now, item_id, run_id),
                )
                if updated.rowcount != 1:
                    raise InvalidRunStateError("finalization item is not active")
                item_event = append_event(
                    connection,
                    EventType.ITEM_COMPLETED,
                    now,
                    {"item_id": item_id},
                    session_id=run_row["session_id"],
                    run_id=run_id,
                )
                item = _item_from_row(
                    connection.execute(
                        "SELECT * FROM items WHERE id = ?", (item_id,)
                    ).fetchone(),
                    None,
                )
            segment_events = transition_segments(
                connection,
                run_id,
                frozenset({SegmentStatus.RUNNING}),
                SegmentStatus.COMPLETED,
                now,
                terminal_reason,
            )
            run, run_event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.FINALIZING}),
                terminal_status,
                terminal_reason,
            )
        events = (
            *((attempt_event,) if attempt_event is not None else ()),
            *((item_event,) if item_event is not None else ()),
            *segment_events,
            run_event,
        )
        return CommittedMutation((item, run), events)

    def fail_run(
        self, run_id: str, error_code: str, *, termination: RunTermination | None = None
    ) -> dict[str, object]:
        return self.fail_run_committed(run_id, error_code, termination=termination).value

    def fail_run_committed(
        self, run_id: str, error_code: str, *, termination: RunTermination | None = None
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            if termination is not None and termination.step_id is not None:
                source = connection.execute(
                    """SELECT a.id, a.status FROM model_attempts a JOIN steps s ON s.id=a.step_id
                    WHERE a.step_id=? AND s.run_id=? ORDER BY a.ordinal DESC LIMIT 1""",
                    (termination.step_id, run_id),
                ).fetchone()
                if source is None or source["status"] != "failed" or (
                    termination.model_attempt_id is not None and source["id"] != termination.model_attempt_id
                ):
                    raise InvalidRunStateError("termination source does not match failed attempt")
                termination = termination.model_copy(update={"model_attempt_id": source["id"]})
            elif termination is not None and termination.model_attempt_id is not None:
                raise InvalidRunStateError("termination source requires its step")
            now = _now_ms()
            events = list(settle_run_children(
                connection, run_id, RunStatus.FAILED, now
            ))
            run, event = transition_run(
                connection,
                run_id,
                frozenset({
                    RunStatus.RUNNING,
                    RunStatus.WAITING_APPROVAL, RunStatus.WAITING_INPUT, RunStatus.WAITING_AGENTS,
                    RunStatus.FINALIZING,
                }),
                RunStatus.FAILED,
                error_code,
                termination=termination,
            )
            events.append(event)
        return CommittedMutation(run, tuple(events))

    def cancel_run(
        self, run_id: str, *, operation_id: str | None = None
    ) -> dict[str, object]:
        def write(connection: sqlite3.Connection) -> dict[str, object]:
            return self._cancel_run_transaction(connection, run_id).value

        return self._write(
            write,
            operation_id=operation_id,
            operation_scope="run/cancel" if operation_id is not None else None,
            operation_request={"runId": run_id} if operation_id is not None else None,
        )

    def request_cancel_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("run not found")
            if row["status"] not in {
                "queued",
                "running",
                "waiting_approval",
                "waiting_input", "waiting_agents",
                "finalizing",
                "canceled",
                "interrupted",
            }:
                raise InvalidRunStateError("run cannot be canceled")
            if row["status"] in {"canceled", "interrupted"}:
                return CommittedMutation(_run_from_row(row), ())
            now = _now_ms()
            connection.execute(
                """
                UPDATE runs
                SET cancel_requested_at = COALESCE(cancel_requested_at, ?),
                    cancel_failure_code = NULL,
                    updated_at = ?
                WHERE id = ?
                """,
                (now, now, run_id),
            )
            run = _run_from_row(connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone())
            event = append_event(
                connection,
                EventType.RUN_UPDATED,
                now,
                {"reason": "cancel_requested"},
                session_id=str(run["sessionId"]),
                run_id=run_id,
            )
        return CommittedMutation(run, (event,))

    def mark_cancel_failed_committed(
        self, run_id: str, failure_code: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT session_id FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("run not found")
            now = _now_ms()
            changed = connection.execute(
                """
                UPDATE runs
                SET cancel_failure_code = ?, updated_at = ?
                WHERE id = ? AND cancel_requested_at IS NOT NULL
                  AND cancel_completed_at IS NULL
                """,
                (failure_code, now, run_id),
            )
            if changed.rowcount != 1:
                raise InvalidRunStateError("cancel is not pending")
            run = _run_from_row(connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone())
            event = append_event(
                connection,
                EventType.RUN_UPDATED,
                now,
                {"reason": "cancel_failed"},
                session_id=row["session_id"],
                run_id=run_id,
            )
        return CommittedMutation(run, (event,))

    def complete_requested_cancel_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("run not found")
            if row["status"] in {RunStatus.CANCELED.value, RunStatus.INTERRUPTED.value}:
                return CommittedMutation(_run_from_row(row), ())
            if row["cancel_requested_at"] is None:
                raise InvalidRunStateError("cancel was not requested")
            current = RunStatus(row["status"])
            expected = frozenset({
                RunStatus.QUEUED,
                RunStatus.RUNNING,
                RunStatus.WAITING_APPROVAL, RunStatus.WAITING_INPUT, RunStatus.WAITING_AGENTS,
                RunStatus.FINALIZING,
            })
            if current not in expected:
                raise InvalidRunStateError("run cannot finish cancellation")
            now = _now_ms()
            events = list(settle_run_children(
                connection, run_id, RunStatus.CANCELED, now
            ))
            run, event = transition_run(
                connection,
                run_id,
                frozenset({current}),
                RunStatus.CANCELED,
                "user_cancel",
            )
            events.append(event)
        return CommittedMutation(run, tuple(events))

    def nonterminal_run_ids(self) -> tuple[str, ...]:
        with self.lock:
            rows = self._connection().execute(
                """
                SELECT id FROM runs
                WHERE status IN (
                    'queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'
                )
                ORDER BY creation_seq
                """
            ).fetchall()
        return tuple(str(row["id"]) for row in rows)

    def cancel_run_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            return self._cancel_run_transaction(connection, run_id)

    def cancel_waiting_approval_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            return self._cancel_run_transaction(
                connection,
                run_id,
                expected=frozenset({RunStatus.WAITING_APPROVAL}),
            )

    def _cancel_run_transaction(
        self,
        connection: sqlite3.Connection,
        run_id: str,
        *,
        expected: frozenset[RunStatus] | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        row = connection.execute(
            "SELECT status, reconciliation_required FROM runs WHERE id = ?", (run_id,)
        ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run not found")
        if row["status"] in {RunStatus.CANCELED.value, RunStatus.INTERRUPTED.value}:
            run = _run_from_row(connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone())
            return CommittedMutation(run, ())
        expected = expected or frozenset({
            RunStatus.QUEUED,
            RunStatus.RUNNING,
            RunStatus.WAITING_APPROVAL, RunStatus.WAITING_INPUT, RunStatus.WAITING_AGENTS,
            RunStatus.FINALIZING,
        })
        current = RunStatus(row["status"])
        if current not in expected:
            raise InvalidRunStateError("run cannot be canceled")
        now = _now_ms()
        connection.execute(
            """
            UPDATE runs
            SET cancel_requested_at = COALESCE(cancel_requested_at, ?)
            WHERE id = ?
            """,
            (now, run_id),
        )
        target = RunStatus.CANCELED
        events = list(settle_run_children(
            connection, run_id, target, now
        ))
        run, event = transition_run(
            connection, run_id, expected, target, "user_cancel"
        )
        events.append(event)
        return CommittedMutation(run, tuple(events))

    def interrupt_run(self, run_id: str) -> dict[str, object]:
        return self.interrupt_run_committed(run_id).value

    def interrupt_run_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            row = connection.execute(
                "SELECT status FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("run not found")
            if row["status"] == "interrupted":
                return CommittedMutation(self.read_run(run_id), ())
            if row["status"] not in {"running", "waiting_approval", "waiting_input", "waiting_agents"}:
                raise InvalidRunStateError("run cannot be interrupted")
            now = _now_ms()
            events = list(settle_run_children(
                connection, run_id, RunStatus.INTERRUPTED, now
            ))
            run, event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.RUNNING, RunStatus.WAITING_APPROVAL, RunStatus.WAITING_INPUT, RunStatus.WAITING_AGENTS}),
                RunStatus.INTERRUPTED,
                "runtime_interrupted",
            )
            events.append(event)
        return CommittedMutation(run, tuple(events))

    def canceled_items_for_run(self, run_id: str) -> list[dict[str, object]]:
        with self.lock:
            connection = self._connection()
            rows = connection.execute(
                """
                SELECT * FROM items
                WHERE run_id = ? AND status = 'canceled'
                ORDER BY ordinal ASC
                """,
                (run_id,),
            ).fetchall()
            tool_rows = connection.execute(
                """
                SELECT tool_calls.* FROM tool_calls
                JOIN items ON items.id = tool_calls.item_id
                WHERE items.run_id = ? AND items.status = 'canceled'
                """,
                (run_id,),
            ).fetchall()
        tools_by_item = {row["item_id"]: row for row in tool_rows}
        return [
            _item_from_row(row, tools_by_item.get(row["id"])) for row in rows
        ]
