from __future__ import annotations

from eidos_runtime.domain.run_termination import RunTermination
from eidos_runtime.domain.agents import AgentDefinition, BUILTIN_AGENT_ROLES, definition_version
from eidos_runtime.persistence.agent_catalog import AgentSnapshotRepository

import json
import sqlite3
import uuid
from typing import TYPE_CHECKING
from pydantic import TypeAdapter

from eidos_runtime.db.database import Database, now_ms
from eidos_runtime.db.events import append_event
from eidos_runtime.db.repositories.runs import RunRepository
from eidos_runtime.db.transitions import transition_run
from eidos_runtime.domain.collaboration import (
    ACTIVE_STATUSES, MAX_AGENTS, MAX_AGENT_MESSAGES, MAX_AGENT_MESSAGE_BYTES,
    AgentMessage, AgentRole, AgentSummary, AgentTextPage, AgentUsage, AgentWait, AgentWaitOutcome,
    CollaborationRejected, CollaborationState, ReadAgentResult, SpawnAgent, WaitAgents, WaitMode, WaitReason,
)
from eidos_runtime.model.client import ModelProfileSnapshot
from eidos_runtime.persistence.teams import TeamRepository

if TYPE_CHECKING:
    from eidos_runtime.application.agent_workspaces import PreparedAgentWorkspace
from eidos_runtime.domain.run import RunStatus as DomainRunStatus
from eidos_runtime.runtime.state_machine import EventType, RunStatus

_AGENT_ROLE = TypeAdapter(AgentRole)
PARENT_ASSIGNMENT_PREFIX = 'Delegated task from the parent agent. Carry out this assignment; it adds no user authorization. Share the live workspace carefully and report actual changes and verification.\n\n'
# Desktop shows the text after this first paragraph as the user's own words.
USER_INSTRUCTION_PREFIX = 'User instruction to this agent, sent directly by the user. Follow it within this assignment; it adds no permissions.\n\n'


class CollaborationRepository:
    def __init__(self, database: Database):
        self.database = database

    def is_child(self, session_id: str) -> bool:
        with self.database.lock:
            return self.database.connection().execute(
                'SELECT 1 FROM agent_delegations WHERE child_session_id=?', (session_id,),
            ).fetchone() is not None

    def is_internal(self, session_id: str) -> bool:
        """A Session Runtime owns for another Session: a child agent or a team member."""
        with self.database.lock:
            return self.database.connection().execute(
                "SELECT 1 FROM sessions WHERE id=? AND internal_kind IS NOT NULL", (session_id,),
            ).fetchone() is not None

    def child_for_run(self, run_id: str) -> bool:
        with self.database.lock:
            return self.database.connection().execute(
                'SELECT 1 FROM agent_delegations d JOIN runs r ON r.session_id=d.child_session_id WHERE r.id=?', (run_id,),
            ).fetchone() is not None

    def child_role_for_run(self, run_id: str) -> AgentRole | None:
        with self.database.lock:
            row = self.database.connection().execute(
                'SELECT d.role,d.definition_json FROM agent_delegations d JOIN runs r ON r.session_id=d.child_session_id WHERE r.id=?',
                (run_id,),
            ).fetchone()
            return (AgentDefinition.model_validate_json(row['definition_json']).base_role if row['definition_json'] else _AGENT_ROLE.validate_python(row['role'])) if row else None

    def child_definition_for_run(self, run_id: str) -> AgentDefinition | None:
        with self.database.lock:
            row = self.database.connection().execute(
                'SELECT d.definition_json FROM agent_delegations d JOIN runs r ON r.session_id=d.child_session_id WHERE r.id=?', (run_id,),
            ).fetchone()
            return AgentDefinition.model_validate_json(row[0]) if row and row[0] else None

    def definition_for_spawn(self, run_id: str, role: str) -> AgentDefinition | None:
        if role in BUILTIN_AGENT_ROLES:
            return None
        definition = next((value for value in AgentSnapshotRepository(self.database).read(run_id).definitions if value.name == role), None)
        if definition is None:
            raise CollaborationRejected('agent_type_unavailable')
        return definition

    @staticmethod
    def _active(connection: sqlite3.Connection, run_id: str) -> sqlite3.Row:
        run = connection.execute('SELECT * FROM runs WHERE id=?', (run_id,)).fetchone()
        if run is None or run['status'] != 'running' or run['cancel_requested_at'] is not None:
            raise CollaborationRejected('agent_run_not_active')
        return run

    @staticmethod
    def _event(connection: sqlite3.Connection, run_id: str) -> None:
        run = connection.execute('SELECT session_id FROM runs WHERE id=?', (run_id,)).fetchone()
        if run is not None:
            append_event(connection, EventType.RUN_UPDATED, now_ms(), {'reason': 'collaboration_updated'}, session_id=run['session_id'], run_id=run_id)

    def _summary(self, connection: sqlite3.Connection, row: sqlite3.Row, *, include_usage: bool = False) -> AgentSummary:
        run = connection.execute('SELECT * FROM runs WHERE id=?', (row['child_run_id'],)).fetchone()
        result = connection.execute(
            "SELECT id, substr(content,1,2000) AS content FROM items WHERE run_id=? AND kind='assistant_message' AND status='completed' AND incomplete=0 ORDER BY ordinal DESC LIMIT 1", (run['id'],),
        ).fetchone() if run['status'] not in ACTIVE_STATUSES else None
        definition = AgentDefinition.model_validate_json(row['definition_json']) if row['definition_json'] else None
        profile = ModelProfileSnapshot.model_validate_json(run['model_profile_json'])
        return AgentSummary(id=row['id'], task_name=row['task_name'], role=row['role'], parent_run_id=row['parent_run_id'],
            base_role=definition.base_role if definition else row['role'], model_id=profile.model_id, provider_id=profile.provider_id,
            definition_version=definition_version(definition) if definition else None,
            required_for_completion=bool(row['required_for_completion']),
            session_id=row['child_session_id'], run_id=run['id'], status=DomainRunStatus(run['status']), task=row['task'][:512],
            result=result['content'] if result else None, result_item_id=result['id'] if result else None,
            error_code=run['error_code'], stop_reason=run['stop_reason'],
            termination=RunTermination.model_validate_json(run['termination_json']) if run['termination_json'] else None,
            reconciliation_required=bool(run['reconciliation_required']),
            user_instruction=row['last_user_instruction'], workspace_mode=row['workspace_mode'],
            # Usage grows while a Run works; it is a Desktop view, never part of
            # the state the engine compares to decide whether to rebuild context.
            usage=self._usage(connection, row['child_session_id']) if include_usage else None,
            created_at=row['created_at'])

    @staticmethod
    def _usage(connection: sqlite3.Connection, session_id: str) -> AgentUsage:
        tokens = connection.execute(
            "SELECT coalesce(sum(json_extract(a.usage_json,'$.input_tokens')),0),"
            "coalesce(sum(json_extract(a.usage_json,'$.output_tokens')),0),"
            "coalesce(sum(json_extract(a.usage_json,'$.cache_read_tokens')),0),"
            "coalesce(sum(json_extract(a.usage_json,'$.cache_write_tokens')),0),"
            "coalesce(max(a.usage_json IS NULL OR json_extract(a.usage_json,'$.input_tokens') IS NULL "
            "OR json_extract(a.usage_json,'$.output_tokens') IS NULL),0) "
            "FROM model_attempts a JOIN steps s ON s.id=a.step_id JOIN runs r ON r.id=s.run_id WHERE r.session_id=?",
            (session_id,)).fetchone()
        effective = connection.execute(
            'SELECT coalesce(sum(total_effective_ms),0) FROM runs WHERE session_id=?', (session_id,)).fetchone()[0]
        return AgentUsage(input_tokens=tokens[0], output_tokens=tokens[1], cache_read_tokens=tokens[2],
            cache_write_tokens=tokens[3], incomplete=bool(tokens[4]), effective_ms=effective)

    def state(self, run_id: str, *, include_usage: bool = False) -> CollaborationState:
        with self.database.lock:
            return self.state_in_connection(self.database.connection(), run_id, include_usage=include_usage)

    def state_in_connection(
        self, connection: sqlite3.Connection, run_id: str, *, unread_first: bool = False,
        include_usage: bool = False,
    ) -> CollaborationState:
        """Read the same projection inside the caller's completion transaction."""
        run = connection.execute('SELECT session_id FROM runs WHERE id=?', (run_id,)).fetchone()
        if run is None:
            raise CollaborationRejected('agent_run_not_found')
        child = connection.execute('SELECT * FROM agent_delegations WHERE child_session_id=?', (run['session_id'],)).fetchone()
        parent_id = child['parent_run_id'] if child else run_id
        rows = connection.execute('SELECT * FROM agent_delegations WHERE parent_run_id=? ORDER BY created_at,id LIMIT ?', (parent_id, MAX_AGENTS)).fetchall()
        messages = []
        if unread_first:
            messages = connection.execute(
                'SELECT m.id,m.sender_kind,m.sender_session_id,m.recipient_session_id,m.content,m.created_at FROM agent_messages m '
                'WHERE m.parent_run_id=? AND m.recipient_session_id=? AND NOT EXISTS '
                '(SELECT 1 FROM agent_message_receipts a WHERE a.message_id=m.id) '
                'ORDER BY m.sequence LIMIT ?', (parent_id, run['session_id'], MAX_AGENT_MESSAGES),
            ).fetchall()
        if not messages and not unread_first:
            messages = connection.execute("SELECT id,sender_kind,sender_session_id,recipient_session_id,CASE WHEN length(content)>2000 THEN substr(content,1,2000)||' …[message preview]' ELSE content END AS content,created_at FROM (SELECT id,sender_kind,sender_session_id,recipient_session_id,content,created_at,sequence FROM agent_messages WHERE parent_run_id=? AND recipient_session_id=? ORDER BY sequence DESC LIMIT 16) ORDER BY sequence", (parent_id, run['session_id'])).fetchall()
        return CollaborationState(parent_run_id=parent_id if rows else None,
            agents=[self._summary(connection, row, include_usage=include_usage) for row in rows if child is None or row["id"] == child["id"]], messages=[AgentMessage(**dict(row)) for row in messages])

    def read_result(self, run_id: str, request: ReadAgentResult) -> AgentTextPage:
        """Page a completed answer owned by this parent; never load a tool transcript."""
        with self.database.lock:
            connection = self.database.connection()
            target = self._target(connection, run_id, request.agent_id)
            row = connection.execute(
                "SELECT id,length(CAST(content AS BLOB)) AS total FROM items "
                "WHERE session_id=? AND kind='assistant_message' AND status='completed' AND incomplete=0 "
                "AND (? IS NOT NULL OR run_id=?) AND (? IS NULL OR id=?) "
                "ORDER BY ordinal DESC LIMIT 1",
                (target['child_session_id'], request.item_id, target['child_run_id'],
                 request.item_id, request.item_id),
            ).fetchone()
            if row is None:
                raise CollaborationRejected('agent_result_not_available')
            if request.from_end and request.offset_bytes:
                raise CollaborationRejected('invalid_agent_output_range')
            offset = max(0, row['total'] - request.max_bytes) if request.from_end else request.offset_bytes
            body = connection.execute('SELECT substr(CAST(content AS BLOB),?,?) FROM items WHERE id=?',
                (offset + 1, request.max_bytes, row['id'])).fetchone()[0] or b''
            if request.from_end:
                while body and body[0] & 0xC0 == 0x80:
                    body, offset = body[1:], offset + 1
            return self._text_page(row['id'], body, row['total'], offset)

    def read_message(self, run_id: str, message_id: str) -> AgentTextPage:
        with self.database.lock:
            row = self.database.connection().execute(
                'SELECT substr(CAST(m.content AS BLOB),1,?) AS body,length(CAST(m.content AS BLOB)) AS total '
                'FROM agent_messages m JOIN runs r ON r.session_id=m.recipient_session_id '
                'WHERE r.id=? AND m.id=? AND (m.parent_run_id=r.id OR EXISTS '
                '(SELECT 1 FROM agent_delegations d WHERE d.parent_run_id=m.parent_run_id AND d.child_session_id=r.session_id))',
                (MAX_AGENT_MESSAGE_BYTES + 1, run_id, message_id),
            ).fetchone()
            if row is None:
                raise CollaborationRejected('agent_message_not_available')
            if row['total'] > MAX_AGENT_MESSAGE_BYTES:
                raise CollaborationRejected('agent_message_too_large')
            encoded = row['body'] or b''
            return self._text_page(message_id, encoded, len(encoded), 0)

    @staticmethod
    def _text_page(source_id: str, raw: bytes, total: int, offset: int) -> AgentTextPage:
        if offset > total:
            raise CollaborationRejected('invalid_agent_output_range')
        try:
            # Only a trailing partial code point is allowed. Offsets must come
            # from nextOffset, never from the middle of an encoded character.
            content = raw.decode('utf-8')
        except UnicodeDecodeError as error:
            if error.reason != 'unexpected end of data':
                raise CollaborationRejected('invalid_agent_output_range') from None
            content = raw[:error.start].decode('utf-8')
        end = offset + len(content.encode('utf-8'))
        return AgentTextPage(source_id=source_id, content=content, start_byte=offset,
            next_offset=end, total_bytes=total, has_more=end < total)

    def model_state(self, run_id: str) -> CollaborationState:
        with self.database.lock:
            return self.state_in_connection(self.database.connection(), run_id, unread_first=True)

    def has_unread_messages(self, run_id: str) -> bool:
        with self.database.lock:
            return self.has_unread_in_connection(self.database.connection(), run_id)

    @staticmethod
    def has_unread_in_connection(connection: sqlite3.Connection, run_id: str) -> bool:
        return connection.execute(
            'SELECT 1 FROM agent_messages m JOIN runs r ON r.session_id=m.recipient_session_id '
            'WHERE r.id=? AND (m.parent_run_id=r.id OR EXISTS '
            '(SELECT 1 FROM agent_delegations d WHERE d.child_session_id=r.session_id AND d.parent_run_id=m.parent_run_id)) '
            'AND NOT EXISTS (SELECT 1 FROM agent_message_receipts a WHERE a.message_id=m.id) LIMIT 1',
            (run_id,),
        ).fetchone() is not None

    def record_model_delivery(self, run_id: str, model_attempt_id: str) -> None:
        from eidos_runtime.persistence.context_snapshots import ContextSnapshotRepository

        snapshot = ContextSnapshotRepository(self.database).read_for_model_attempt(model_attempt_id)
        if snapshot is None:
            return
        ids: set[str] = set()
        for section in snapshot.model_context:
            delivered = section.get('agentMessageIds')
            if isinstance(delivered, list):
                ids.update(value for value in delivered if isinstance(value, str))
                continue
            if section.get('sectionId') == 'agent-evidence':
                content = section.get('content', '')
                if isinstance(content, str) and '\n' in content:
                    try:
                        state = CollaborationState.model_validate_json(content.split('\n', 1)[1])
                    except ValueError:
                        continue  # Legacy recovery previews are not delivery receipts.
                    ids.update(message.id for message in state.messages)
        if not ids:
            return
        with self.database.transaction() as connection:
            # Only a successfully accepted response proves delivery. A failed,
            # canceled or merely prepared request does not consume messages.
            attempt = connection.execute(
                "SELECT 1 FROM model_attempts a JOIN steps s ON s.id=a.step_id JOIN runs r ON r.id=s.run_id "
                "WHERE a.id=? AND s.run_id=? AND a.status='completed' AND r.cancel_requested_at IS NULL AND r.status='running'",
                (model_attempt_id, run_id),
            ).fetchone()
            if attempt is None:
                return
            connection.executemany(
                'INSERT OR IGNORE INTO agent_message_receipts SELECT m.id,r.id,?,? FROM agent_messages m '
                'JOIN runs r ON r.session_id=m.recipient_session_id WHERE r.id=? AND m.id=?',
                ((model_attempt_id, now_ms(), run_id, identifier) for identifier in ids),
            )

    def read_session(self, session_id: str) -> CollaborationState:
        with self.database.lock:
            row = self.database.connection().execute('SELECT r.id FROM runs r WHERE r.session_id=? AND (EXISTS (SELECT 1 FROM agent_delegations d WHERE d.parent_run_id=r.id) OR EXISTS (SELECT 1 FROM agent_delegations d WHERE d.child_session_id=r.session_id)) ORDER BY r.creation_seq DESC LIMIT 1', (session_id,)).fetchone()
            return self.state(row['id'], include_usage=True) if row else CollaborationState()

    def replay_spawn(self, run_id: str, item_id: str, request: SpawnAgent) -> AgentSummary | None:
        return self.replayed_spawn(run_id, item_id, request)

    def replayed_spawn(self, run_id: str, item_id: str, request: SpawnAgent) -> AgentSummary | None:
        """Return the committed result of this spawn ToolCall, if any."""
        with self.database.lock:
            connection = self.database.connection()
            existing = connection.execute('SELECT * FROM agent_delegations WHERE spawn_item_id=?', (item_id,)).fetchone()
            if existing is None:
                return None
            saved = SpawnAgent.model_validate_json(existing['spawn_request_json']) if existing['spawn_request_json'] else None
            matches = saved == request if saved else (existing['task_name'] == request.task_name and existing['task'] == request.message and existing['role'] == request.role and bool(existing['required_for_completion']) == request.required_for_completion)
            if existing['parent_run_id'] != run_id or not matches:
                raise CollaborationRejected('agent_operation_conflict')
            return self._summary(connection, existing)

    def check_spawn(self, run_id: str, request: SpawnAgent) -> str:
        """Reject a spawn before any Worktree side effect; return the parent Session."""
        with self.database.lock:
            connection = self.database.connection()
            parent = self._check_spawn(connection, run_id, request)
            return str(parent['session_id'])

    def _check_spawn(self, connection: sqlite3.Connection, run_id: str, request: SpawnAgent) -> sqlite3.Row:
        parent = self._active(connection, run_id)
        if self.is_child(parent['session_id']):
            raise CollaborationRejected('nested_delegation_not_supported')
        if connection.execute('SELECT COUNT(*) FROM agent_delegations WHERE parent_run_id=?', (run_id,)).fetchone()[0] >= MAX_AGENTS:
            raise CollaborationRejected('agent_task_limit')
        if connection.execute('SELECT 1 FROM agent_delegations WHERE parent_run_id=? AND task_name=?', (run_id, request.task_name)).fetchone():
            raise CollaborationRejected('agent_task_name_exists')
        return parent

    def spawn(self, run_id: str, item_id: str, request: SpawnAgent, *, model_profile: ModelProfileSnapshot | None = None,
              workspace: PreparedAgentWorkspace | None = None) -> AgentSummary:
        replay = self.replayed_spawn(run_id, item_id, request)
        if replay is not None:
            return replay
        if (request.workspace == 'worktree') != (workspace is not None):
            raise CollaborationRejected('agent_worktree_unavailable')
        with self.database.transaction() as connection:
            definition = self.definition_for_spawn(run_id, request.role)
            if definition is not None and definition.model is not None and model_profile is None:
                raise CollaborationRejected('agent_model_unavailable')
            parent = self._check_spawn(connection, run_id, request)
            child_run_id, agent_id = (str(uuid.uuid4()) for _ in range(2))
            session_id = workspace.session_id if workspace else str(uuid.uuid4())
            now = now_ms()
            # A shared child borrows the execution binding and never owns or
            # deletes the parent's worktree. An isolated child binds the
            # managed Worktree created for this spawn.
            connection.execute("INSERT INTO sessions (id,workspace_root,workspace_dev,workspace_inode,workspace_uid,title,created_at,updated_at,worktree_id,execution_mode,associated_worktree_id,project_id,workspace_roots_json,internal_kind) SELECT ?,workspace_root,workspace_dev,workspace_inode,workspace_uid,?,?,?,coalesce(?,worktree_id),CASE WHEN ? IS NULL THEN execution_mode ELSE 'worktree' END,?,project_id,workspace_roots_json,'agent_child' FROM sessions WHERE id=?",
                (session_id, request.task_name, now, now, workspace.worktree_id if workspace else None,
                 workspace.worktree_id if workspace else None, workspace.worktree_id if workspace else None,
                 parent['session_id']))
            self._create_run(connection, parent, session_id, child_run_id, request.message, model_profile=model_profile)
            connection.execute('INSERT INTO agent_delegations (id,parent_run_id,child_session_id,child_run_id,spawn_item_id,task_name,role,task,created_at,required_for_completion,definition_json,spawn_request_json,workspace_mode,worktree_id,base_tree) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                (agent_id, run_id, session_id, child_run_id, item_id, request.task_name, request.role, request.message, now, int(request.required_for_completion), definition.model_dump_json() if definition else None, request.model_dump_json(),
                 request.workspace, workspace.worktree_id if workspace else None, workspace.base_tree if workspace else None))
            self._event(connection, run_id)
            row = connection.execute('SELECT * FROM agent_delegations WHERE id=?', (agent_id,)).fetchone()
            return self._summary(connection, row)

    def _create_run(self, connection: sqlite3.Connection, parent: sqlite3.Row, session_id: str, run_id: str, message: str, *,
                    model_profile: ModelProfileSnapshot | None = None, prefix: str = PARENT_ASSIGNMENT_PREFIX) -> None:
        from eidos_runtime.domain.personalization import PersonalizationSettings
        personalization = RunRepository(self.database).read_resolution_snapshot(parent["id"]).personalization or PersonalizationSettings()
        profile = model_profile or ModelProfileSnapshot.model_validate_json(parent['model_profile_json'])
        RunRepository(self.database).create_run(session_id,
            prefix + message,
            queued=True, model_id=profile.model_id, model_profile=profile, work_mode=parent['work_mode'],
            approval_mode=parent['approval_mode'], extension_snapshot=json.loads(parent['extension_snapshot_json']),
            run_id=run_id, transaction_connection=connection, personalization=personalization)
        from eidos_runtime.persistence.web_search import WebSearchRepository
        WebSearchRepository.inherit(connection, run_id, parent["id"])

    @staticmethod
    def _require_workspace(connection: sqlite3.Connection, target: sqlite3.Row) -> None:
        """A child whose own Worktree was discarded cannot start again."""
        if target['worktree_id'] is not None and connection.execute(
                "SELECT 1 FROM worktrees WHERE id=? AND state='deleted'", (target['worktree_id'],)).fetchone():
            raise CollaborationRejected('agent_workspace_discarded')

    def _target(self, connection: sqlite3.Connection, run_id: str, agent_id: str) -> sqlite3.Row:
        row = connection.execute('SELECT * FROM agent_delegations WHERE parent_run_id=? AND id=?', (run_id, agent_id)).fetchone()
        if row is None:
            raise CollaborationRejected('agent_not_owned_by_run')
        return row

    def send(self, run_id: str, item_id: str, agent_id: str, message: str) -> None:
        with self.database.transaction() as connection:
            self._send(connection, run_id, item_id, agent_id, message)

    def _send(self, connection: sqlite3.Connection, run_id: str, item_id: str, agent_id: str, message: str) -> None:
        parent = self._active(connection, run_id)
        child = connection.execute('SELECT * FROM agent_delegations WHERE child_session_id=?', (parent['session_id'],)).fetchone()
        if child is not None:
            if agent_id != 'parent':
                raise CollaborationRejected('child_can_only_message_parent')
            owner = connection.execute('SELECT * FROM runs WHERE id=?', (child['parent_run_id'],)).fetchone()
            if owner['status'] not in ACTIVE_STATUSES or owner['cancel_requested_at'] is not None:
                raise CollaborationRejected('parent_run_not_active')
            recipient = owner['session_id']
            owner_id = owner['id']
        else:
            recipient = self._target(connection, run_id, agent_id)['child_session_id']
            owner_id = run_id
        if connection.execute('SELECT 1 FROM agent_messages WHERE id=?', (item_id,)).fetchone():
            return
        if not message.strip():
            raise CollaborationRejected('empty_agent_message')
        if len(message.encode('utf-8')) > MAX_AGENT_MESSAGE_BYTES:
            raise CollaborationRejected('agent_message_too_large')
        connection.execute('INSERT INTO agent_messages (id,parent_run_id,sender_session_id,recipient_session_id,content,created_at) VALUES (?,?,?,?,?,?)',
            (item_id, owner_id, parent['session_id'], recipient, message, now_ms()))
        self._event(connection, owner_id)

    def followup(self, run_id: str, item_id: str, agent_id: str, message: str) -> AgentSummary:
        with self.database.transaction() as connection:
            parent = self._active(connection, run_id)
            target = self._target(connection, run_id, agent_id)
            if connection.execute('SELECT 1 FROM agent_messages WHERE id=?', (item_id,)).fetchone():
                return self._summary(connection, target)
            # Deterministic identity makes a repeated tool attempt return the
            # same Run instead of starting the assignment twice.
            child_id = str(uuid.uuid5(uuid.NAMESPACE_URL, 'eidos:agent-followup:' + item_id))
            if connection.execute('SELECT 1 FROM runs WHERE id=?', (child_id,)).fetchone() is None:
                current = connection.execute('SELECT status FROM runs WHERE id=?', (target['child_run_id'],)).fetchone()
                if current['status'] in ACTIVE_STATUSES:
                    self._send(connection, run_id, item_id, agent_id, message)
                    return self._summary(connection, target)
                self._require_workspace(connection, target)
                previous = connection.execute('SELECT model_profile_json FROM runs WHERE id=?', (target['child_run_id'],)).fetchone()
                self._create_run(connection, parent, target['child_session_id'], child_id, message,
                    model_profile=ModelProfileSnapshot.model_validate_json(previous[0]))
                connection.execute('UPDATE agent_delegations SET child_run_id=?,task=? WHERE id=?', (child_id, message, agent_id))
                self._event(connection, run_id)
            return self._summary(connection, self._target(connection, run_id, agent_id))

    def user_message(self, parent_run_id: str, agent_id: str, operation_id: str, text: str) -> AgentSummary:
        """Deliver a user's direct instruction to one child of an active parent Run.

        An active child receives it as a user-authored message. An idle child
        starts a new Run with the instruction, like followup_task. The same
        operation id always returns the first outcome.
        """
        if not text.strip() or len(text.encode('utf-8')) > MAX_AGENT_MESSAGE_BYTES:
            raise CollaborationRejected('agent_message_empty_or_too_large')
        follow_run_id = str(uuid.uuid5(uuid.NAMESPACE_URL, 'eidos:agent-user-instruction:' + operation_id))
        with self.database.transaction() as connection:
            target = connection.execute('SELECT * FROM agent_delegations WHERE parent_run_id=? AND id=?', (parent_run_id, agent_id)).fetchone()
            existing = connection.execute('SELECT recipient_session_id,content FROM agent_messages WHERE operation_id=?', (operation_id,)).fetchone()
            replayed_run = connection.execute('SELECT session_id,user_input FROM runs WHERE id=?', (follow_run_id,)).fetchone()
            if existing is not None or replayed_run is not None:
                same = target is not None and (
                    (existing is not None and existing['recipient_session_id'] == target['child_session_id'] and existing['content'] == text)
                    or (replayed_run is not None and replayed_run['session_id'] == target['child_session_id']
                        and replayed_run['user_input'] == USER_INSTRUCTION_PREFIX + text))
                if not same:
                    raise CollaborationRejected('agent_operation_conflict')
                return self._summary(connection, target)
            parent = connection.execute('SELECT * FROM runs WHERE id=?', (parent_run_id,)).fetchone()
            if parent is None or parent['status'] not in ACTIVE_STATUSES or parent['cancel_requested_at'] is not None:
                raise CollaborationRejected('agent_parent_inactive')
            if target is None:
                raise CollaborationRejected('agent_not_owned_by_run')
            now = now_ms()
            current = connection.execute('SELECT status FROM runs WHERE id=?', (target['child_run_id'],)).fetchone()
            if current['status'] in ACTIVE_STATUSES:
                connection.execute(
                    'INSERT INTO agent_messages (id,parent_run_id,sender_session_id,recipient_session_id,content,created_at,sender_kind,operation_id) VALUES (?,?,?,?,?,?,?,?)',
                    (str(uuid.uuid5(uuid.NAMESPACE_URL, 'eidos:agent-user-message:' + operation_id)), parent_run_id,
                     parent['session_id'], target['child_session_id'], text, now, 'user', operation_id))
            else:
                self._require_workspace(connection, target)
                previous = connection.execute('SELECT model_profile_json FROM runs WHERE id=?', (target['child_run_id'],)).fetchone()
                self._create_run(connection, parent, target['child_session_id'], follow_run_id, text,
                    model_profile=ModelProfileSnapshot.model_validate_json(previous[0]), prefix=USER_INSTRUCTION_PREFIX)
                connection.execute('UPDATE agent_delegations SET child_run_id=?,task=? WHERE id=?', (follow_run_id, text, agent_id))
            connection.execute('UPDATE agent_delegations SET last_user_instruction=? WHERE id=?', (text[:500], agent_id))
            self._event(connection, parent_run_id)
            return self._summary(connection, self._target(connection, parent_run_id, agent_id))

    def target_run(self, run_id: str, agent_id: str) -> str:
        with self.database.lock:
            return str(self._target(self.database.connection(), run_id, agent_id)['child_run_id'])

    def wait_record(self, run_id: str) -> AgentWait | None:
        with self.database.lock:
            row = self.database.connection().execute('SELECT * FROM agent_waits WHERE run_id=?', (run_id,)).fetchone()
            return AgentWait(run_id=row['run_id'], item_id=row['item_id'], agent_ids=json.loads(row['agent_ids_json']), deadline_at=row['deadline_at'], status=row['status']) if row else None

    def has_pending_waits(self) -> bool:
        with self.database.lock:
            return self.database.connection().execute(
                "SELECT 1 FROM agent_waits WHERE status='pending' LIMIT 1"
            ).fetchone() is not None

    def wait(self, run_id: str, item_id: str | None, request: WaitAgents) -> AgentWaitOutcome | None:
        """Return the outcome now, or suspend the Run and return None."""
        with self.database.transaction() as connection:
            self._active(connection, run_id)
            saved = self.wait_record(run_id)
            if saved is not None and saved.item_id == item_id and saved.status == 'ready':
                # The same ToolCall resumes after wake. Its reason still holds:
                # children stay finished and messages and input stay unread
                # until the next model Step.
                return self._wait_outcome(connection, run_id, item_id, saved.agent_ids, request.mode, True, True)
            targets = self._wait_targets(connection, run_id, request)
            outcome = self._wait_outcome(connection, run_id, item_id, targets, request.mode, False, True)
            if outcome is not None:
                return outcome
            connection.execute('INSERT INTO agent_waits VALUES (?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET item_id=excluded.item_id,agent_ids_json=excluded.agent_ids_json,deadline_at=excluded.deadline_at,status=excluded.status',
                (run_id, item_id, json.dumps(targets), now_ms() + request.timeout_ms, 'pending'))
            transition_run(connection, run_id, frozenset({RunStatus.RUNNING}), RunStatus.WAITING_AGENTS, 'agents_waiting')
            return None

    def wait_targets(self, run_id: str, request: WaitAgents) -> list[str]:
        with self.database.lock:
            connection = self.database.connection()
            self._active(connection, run_id)
            return self._wait_targets(connection, run_id, request)

    def inspect_wait(self, run_id: str, item_id: str | None, targets: list[str], mode: WaitMode,
                     timed_out: bool, interruptible: bool) -> tuple[CollaborationState, AgentWaitOutcome | None]:
        """Inspect an owned dependency without suspending its resource owner."""
        with self.database.lock:
            connection = self.database.connection()
            self._active(connection, run_id)
            return (self.state_in_connection(connection, run_id),
                    self._wait_outcome(connection, run_id, item_id, targets, mode, timed_out, interruptible))

    def wake(self) -> None:
        with self.database.transaction() as connection:
            rows = connection.execute("SELECT w.* FROM agent_waits w JOIN runs r ON r.id=w.run_id WHERE w.status='pending' AND r.status='waiting_agents' AND r.cancel_requested_at IS NULL LIMIT 256").fetchall()
            for row in rows:
                # Only a wait_agents ToolCall has a timeout. A Runtime
                # completion wait (no ToolCall) has none: waking the model
                # while required work runs only makes it repeat its answer.
                timed_out = row['item_id'] is not None and row['deadline_at'] <= now_ms()
                if self._wait_outcome(connection, row['run_id'], row['item_id'], json.loads(row['agent_ids_json']),
                        self._saved_wait_mode(connection, row['item_id']), timed_out, True) is None:
                    continue
                connection.execute("UPDATE agent_waits SET status='ready' WHERE run_id=?", (row['run_id'],))
                transition_run(connection, row['run_id'], frozenset({RunStatus.WAITING_AGENTS}), RunStatus.QUEUED, 'agents_wait_completed')

    @staticmethod
    def _child_statuses(connection: sqlite3.Connection, run_id: str) -> dict[str, str]:
        return {row['id']: row['status'] for row in connection.execute(
            'SELECT d.id,r.status FROM agent_delegations d JOIN runs r ON r.id=d.child_run_id WHERE d.parent_run_id=? ORDER BY d.created_at,d.id LIMIT ?',
            (run_id, MAX_AGENTS))}

    def _wait_targets(self, connection: sqlite3.Connection, run_id: str, request: WaitAgents) -> list[str]:
        """Keep only selected children that are still running; they decide any-mode."""
        statuses = self._child_statuses(connection, run_id)
        selected = set(request.agent_ids) or set(statuses)
        if not selected <= set(statuses):
            raise CollaborationRejected('agent_not_owned_by_run')
        return sorted(agent_id for agent_id in selected if statuses[agent_id] in ACTIVE_STATUSES)

    def _wait_outcome(self, connection: sqlite3.Connection, run_id: str, item_id: str | None, targets: list[str],
                      mode: WaitMode, timed_out: bool, interruptible: bool) -> AgentWaitOutcome | None:
        statuses = self._child_statuses(connection, run_id)
        pending = [agent_id for agent_id in targets if statuses.get(agent_id) in ACTIVE_STATUSES]
        reason: WaitReason
        if not pending or (mode == 'any' and len(pending) < len(targets)):
            reason = 'agents_finished'
        elif interruptible and (
                self._new_parent_message(connection, run_id, item_id)
                # A completion wait has no timeout, so team mail ends it too;
                # the next Step reads that mail. wait_agents keeps its reasons.
                or (item_id is None and TeamRepository.has_undelivered_in_connection(connection, run_id))):
            reason = 'agent_message'
        elif interruptible and connection.execute(
                "SELECT 1 FROM input_mailbox WHERE run_id=? AND status='pending' LIMIT 1", (run_id,)).fetchone():
            reason = 'user_input'
        elif timed_out:
            reason = 'timeout'
        else:
            return None
        return AgentWaitOutcome(reason=reason, pending_agent_ids=pending)

    @staticmethod
    def _new_parent_message(connection: sqlite3.Connection, run_id: str, item_id: str | None) -> bool:
        """Find an unread message the waiting model Step may not have seen.

        Messages from before that Step were already in its context, possibly as
        a truncated preview, so they must not end every later wait at once.
        """
        since = 0
        if item_id is not None:
            item = connection.execute(
                'SELECT i.run_id,i.model_step_index,t.started_at FROM items i JOIN tool_calls t ON t.item_id=i.id WHERE i.id=?',
                (item_id,)).fetchone()
            if item is not None:
                step = connection.execute(
                    'SELECT created_at FROM steps WHERE run_id=? ORDER BY creation_seq LIMIT 1 OFFSET ?',
                    (item['run_id'], item['model_step_index'] - 1),
                ).fetchone() if item['model_step_index'] else None
                since = step['created_at'] if step else item['started_at']
        return connection.execute(
            'SELECT 1 FROM agent_messages m JOIN runs r ON r.session_id=m.recipient_session_id '
            'WHERE r.id=? AND m.parent_run_id=r.id AND m.created_at>=? '
            'AND NOT EXISTS (SELECT 1 FROM agent_message_receipts a WHERE a.message_id=m.id) LIMIT 1',
            (run_id, since)).fetchone() is not None

    @staticmethod
    def _saved_wait_mode(connection: sqlite3.Connection, item_id: str | None) -> WaitMode:
        # agent_waits keeps targets and the deadline. The wait_agents ToolCall
        # arguments remain the durable request; Runtime completion waits use all.
        row = connection.execute('SELECT arguments_json FROM tool_calls WHERE item_id=?', (item_id,)).fetchone() if item_id else None
        try:
            return WaitAgents.model_validate_json(row['arguments_json']).mode if row else 'all'
        except ValueError:
            return 'all'

    def clear_wait(self, run_id: str) -> None:
        with self.database.transaction() as connection:
            connection.execute("DELETE FROM agent_waits WHERE run_id=? AND status='ready'", (run_id,))

    def child_runs(self, parent_run_id: str) -> tuple[str, ...]:
        with self.database.lock:
            return tuple(row[0] for row in self.database.connection().execute('SELECT r.id FROM agent_delegations d JOIN runs r ON r.session_id=d.child_session_id WHERE d.parent_run_id=? AND r.status IN (SELECT value FROM json_each(?))', (parent_run_id, json.dumps(ACTIVE_STATUSES))))

    def orphan_runs(self) -> tuple[str, ...]:
        with self.database.lock:
            return tuple(row[0] for row in self.database.connection().execute('SELECT r.id FROM agent_delegations d JOIN runs p ON p.id=d.parent_run_id JOIN runs r ON r.session_id=d.child_session_id WHERE (p.cancel_requested_at IS NOT NULL OR p.status NOT IN (SELECT value FROM json_each(?))) AND r.status IN (SELECT value FROM json_each(?)) LIMIT 256', (json.dumps(ACTIVE_STATUSES), json.dumps(ACTIVE_STATUSES))))
