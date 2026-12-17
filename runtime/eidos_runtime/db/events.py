from __future__ import annotations

import json
import sqlite3
from typing import Literal

from pydantic import Field, ValidationError

from eidos_runtime.protocol.schemas import (
    ClosedModel,
    EventEnvelopeDto,
    PluginRecordDto,
    McpServerRecordDto,
    RunDto,
    SessionDto,
)
from eidos_runtime.sandbox.sensitive import default_scanner
from eidos_runtime.runtime.state_machine import EventType, RunStatus
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.domain.completion import CompletionCheckRecord
from eidos_runtime.domain.run_termination import RunTermination
from eidos_runtime.domain.queued_runs import QueuedRunChange
from eidos_runtime.domain.context_management import ContextCompactionRecord
from eidos_runtime.domain.model_retry import ModelRetryCause, ModelRetryStatus
from eidos_runtime.domain.goal import GoalStatus


EVENT_CONTRACT_VERSION = 1


class SkillStateChangedPayload(ClosedModel):
    qualified_id: str = Field(alias="qualifiedId")
    enabled: bool
    removed: bool


class SidebarPinsChangedPayload(ClosedModel):
    pass


class BrowserGrantChangedPayload(ClosedModel):
    session_id: str = Field(alias="sessionId")
    active: bool


class McpConnectionChangedPayload(ClosedModel):
    plugin_id: str = Field(alias="pluginId")
    server_id: str = Field(alias="serverId")
    status: Literal["disconnected", "connecting", "connected", "expired", "error"]
    updated_at: int = Field(alias="updatedAt")


class PersonalChangedPayload(ClosedModel):
    id: str


class AutomationChangedPayload(ClosedModel):
    id: str


class GoalChangedPayload(ClosedModel):
    session_id: str = Field(alias="sessionId")
    status: GoalStatus | None = None
    kind: Literal["started", "edited", "status", "progress"] = "progress"
    reason: str | None = None


class TeamChangedPayload(ClosedModel):
    session_id: str = Field(alias="sessionId")
    team_id: str | None = Field(default=None, alias="teamId")
    kind: Literal["proposal", "team", "member", "task", "message", "status"] = "team"


class BackgroundTaskChangedPayload(ClosedModel):
    session_id: str = Field(alias="sessionId")
    run_id: str = Field(alias="runId")
    tool_call_id: str = Field(alias="toolCallId")


class SessionCreatedPayload(ClosedModel):
    session: SessionDto


class SessionTitleUpdatedPayload(ClosedModel):
    title: str


class SessionTitleGenerationStartedPayload(ClosedModel):
    pass


class SessionTitleGenerationFailedPayload(ClosedModel):
    reason: str


class SessionHandoffCompletedPayload(ClosedModel):
    execution_mode: str = Field(alias="executionMode")
    worktree_id: str | None = Field(default=None, alias="worktreeId")
    associated_worktree_id: str | None = Field(
        default=None, alias="associatedWorktreeId"
    )


class RunCreatedPayload(ClosedModel):
    run: RunDto


class RunQueueChangedPayload(ClosedModel):
    change: QueuedRunChange


class RunStatusChangedPayload(ClosedModel):
    previous: RunStatus
    current: RunStatus
    reason: str | None = None
    termination: RunTermination | None = None


class RunUpdatedPayload(ClosedModel):
    reason: str
    compaction: ContextCompactionRecord | None = Field(default=None, exclude_if=lambda value: value is None)
    compaction_started_at: int | None = Field(default=None, alias="compactionStartedAt", ge=0)
    completion_check: CompletionCheckRecord | None = Field(default=None, alias="completionCheck")
    binding_id: str | None = Field(
        default=None,
        alias="bindingId",
        min_length=1,
        max_length=256,
    )
    manifest_hash: str | None = Field(
        default=None,
        alias="manifestHash",
        pattern=r"^[0-9a-f]{64}$",
    )
    requirements_hash: str | None = Field(
        default=None,
        alias="requirementsHash",
        pattern=r"^[0-9a-f]{64}$",
    )
    catalog_hash: str | None = Field(
        default=None,
        alias="catalogHash",
        pattern=r"^[0-9a-f]{64}$",
    )
    status: Literal["ready", "missing", "incompatible", "invalid"] | None = None
    qualified_skill_id: str | None = Field(
        default=None,
        alias="qualifiedSkillId",
        min_length=1,
        max_length=256,
    )


class EntityStatusChangedPayload(ClosedModel):
    entity_id: str
    previous: str
    current: str
    reason: str | None = None


class ItemEventPayload(ClosedModel):
    item_id: str = Field(alias="itemId")


class ItemDeltaEventPayload(ItemEventPayload):
    sequence: int
    delta: str
    offset: int | None = Field(default=None, ge=0)


class ToolCallEventPayload(ClosedModel):
    tool_call_id: str
    code: str | None = None


class ReconciliationEventPayload(ClosedModel):
    epoch: int
    reason: str


class PluginEventPayload(ClosedModel):
    plugin: PluginRecordDto


class McpServerEventPayload(ClosedModel):
    server: McpServerRecordDto


class McpToolListChangedPayload(ClosedModel):
    plugin_id: str = Field(alias="pluginId")
    server_id: str = Field(alias="serverId")


class ContextCompactedPayload(ClosedModel):
    summary_id: str = Field(alias="summaryId")
    source_item_count: int = Field(alias="sourceItemCount")
    phase: str
    compaction: ContextCompactionRecord | None = Field(default=None, exclude_if=lambda value: value is None)


class ModelRetryChangedPayload(ClosedModel):
    request_group_id: str = Field(alias="requestGroupId", min_length=1, max_length=80)
    started_at: int = Field(alias="startedAt", ge=0)
    status: ModelRetryStatus
    retry_index: int = Field(alias="retryIndex", ge=0, le=64)
    cause: ModelRetryCause
    http_status: int | None = Field(default=None, alias="httpStatus", ge=100, le=599)
    retry_after_applied: bool = Field(default=False, alias="retryAfterApplied")
    next_retry_at: int | None = Field(default=None, alias="nextRetryAt", ge=0)
    deadline_at: int | None = Field(default=None, alias="deadlineAt", ge=0)
    provider_id: str | None = Field(default=None, alias="providerId", min_length=1, max_length=128)
    model_id: str | None = Field(default=None, alias="modelId", min_length=1, max_length=128)


class InputEventPayload(ClosedModel):
    input_id: str = Field(alias="inputId")


class MemoryChangedPayload(ClosedModel):
    scope_id: str = Field(alias="scopeId")
    generation: int
    privacy_epoch: int = Field(alias="privacyEpoch")
    reason: str


EVENT_PAYLOADS: dict[EventType, type[ClosedModel]] = {
    EventType.HOOK_SOURCES_CHANGED: AutomationChangedPayload,
    EventType.GUARDRAILS_CHANGED: AutomationChangedPayload,
    EventType.SHELL_ENVIRONMENT_CHANGED: AutomationChangedPayload,
    EventType.PERSONALIZATION_CHANGED: AutomationChangedPayload,
    EventType.WEB_SEARCH_CHANGED: AutomationChangedPayload,
    EventType.CHANNEL_CHANGED: AutomationChangedPayload,
    EventType.PERSONAL_CHANGED: PersonalChangedPayload,
    EventType.AUTOMATION_CHANGED: AutomationChangedPayload,
    EventType.PROJECT_UPDATED: AutomationChangedPayload,
    EventType.SESSION_CREATED: SessionCreatedPayload,
    EventType.SESSION_TITLE_UPDATED: SessionTitleUpdatedPayload,
    EventType.SESSION_TITLE_GENERATION_STARTED: SessionTitleGenerationStartedPayload,
    EventType.SESSION_TITLE_GENERATION_FAILED: SessionTitleGenerationFailedPayload,
    EventType.SESSION_HANDOFF_COMPLETED: SessionHandoffCompletedPayload,
    EventType.RUN_CREATED: RunCreatedPayload,
    EventType.RUN_QUEUE_CHANGED: RunQueueChangedPayload,
    EventType.RUN_UPDATED: RunUpdatedPayload,
    EventType.RUN_STATUS_CHANGED: RunStatusChangedPayload,
    EventType.SEGMENT_CREATED: EntityStatusChangedPayload,
    EventType.SEGMENT_STATUS_CHANGED: EntityStatusChangedPayload,
    EventType.STEP_STATUS_CHANGED: EntityStatusChangedPayload,
    EventType.ITEM_STARTED: ItemEventPayload,
    EventType.ITEM_UPDATED: ItemEventPayload,
    EventType.ITEM_DELTA: ItemDeltaEventPayload,
    EventType.ITEM_COMPLETED: ItemEventPayload,
    EventType.APPROVAL_STATUS_CHANGED: EntityStatusChangedPayload,
    EventType.TOOL_CALL_STARTED: ToolCallEventPayload,
    EventType.TOOL_CALL_COMPLETED: ToolCallEventPayload,
    EventType.FINALIZATION_STATUS_CHANGED: EntityStatusChangedPayload,
    EventType.RECONCILIATION_REQUIRED: ReconciliationEventPayload,
    EventType.RECONCILIATION_CLEARED: ReconciliationEventPayload,
    EventType.PLUGIN_IMPORTED: PluginEventPayload,
    EventType.PLUGIN_STATE_CHANGED: PluginEventPayload,
    EventType.SKILL_STATE_CHANGED: SkillStateChangedPayload,
    EventType.SIDEBAR_PINS_CHANGED: SidebarPinsChangedPayload,
    EventType.MCP_SERVER_STATE_CHANGED: McpServerEventPayload,
    EventType.MCP_CONNECTION_CHANGED: McpConnectionChangedPayload,
    EventType.MCP_TOOL_LIST_CHANGED: McpToolListChangedPayload,
    EventType.CONTEXT_COMPACTED: ContextCompactedPayload,
    EventType.MODEL_RETRY_CHANGED: ModelRetryChangedPayload,
    EventType.INPUT_QUEUED: InputEventPayload,
    EventType.INPUT_INJECTED: InputEventPayload,
    EventType.MEMORY_CHANGED: MemoryChangedPayload,
    EventType.BROWSER_GRANT_CHANGED: BrowserGrantChangedPayload,
    EventType.BROWSER_SETTINGS_CHANGED: AutomationChangedPayload,
    EventType.GOAL_CHANGED: GoalChangedPayload,
    EventType.TEAM_CHANGED: TeamChangedPayload,
    EventType.BACKGROUND_TASK_CHANGED: BackgroundTaskChangedPayload,
}


class IncompatibleEventError(ValueError):
    pass


def append_event(
    connection: sqlite3.Connection,
    event_type: EventType,
    occurred_at: int,
    payload: dict[str, object],
    *,
    session_id: str | None = None,
    run_id: str | None = None,
) -> dict[str, object]:
    hit_fault("sqlite_append_event_failure")
    validated = EVENT_PAYLOADS[event_type].model_validate(payload).to_json_value()
    scanned = default_scanner().scan_json(validated)
    assert isinstance(scanned, dict)
    validated = EVENT_PAYLOADS[event_type].model_validate_json(
        json.dumps(scanned, ensure_ascii=False, separators=(",", ":"))
    ).to_json_value()
    cursor = connection.execute(
        """
        INSERT INTO events (
            event_contract_version, event_type, occurred_at,
            session_id, run_id, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            EVENT_CONTRACT_VERSION,
            event_type.value,
            occurred_at,
            session_id,
            run_id,
            json.dumps(validated, ensure_ascii=False, separators=(",", ":"), sort_keys=True),
        ),
    )
    connection.execute(
        """
        INSERT INTO event_outbox (event_id, status)
        VALUES (?, 'pending')
        """,
        (cursor.lastrowid,),
    )
    return EventEnvelopeDto.model_validate({
        "eventContractVersion": EVENT_CONTRACT_VERSION,
        "eventId": cursor.lastrowid,
        "eventType": event_type.value,
        "occurredAt": occurred_at,
        "sessionId": session_id,
        "runId": run_id,
        "payload": validated,
    }).to_json_value()


def event_from_row(row: sqlite3.Row) -> dict[str, object] | None:
    if row["event_contract_version"] != EVENT_CONTRACT_VERSION:
        raise IncompatibleEventError("event contract version is incompatible")
    try:
        event_type = EventType(row["event_type"])
    except ValueError:
        return None
    try:
        payload = EVENT_PAYLOADS[event_type].model_validate_json(row["payload_json"])
    except ValidationError as error:
        raise IncompatibleEventError("event payload is incompatible") from error
    return EventEnvelopeDto.model_validate({
        "eventContractVersion": EVENT_CONTRACT_VERSION,
        "eventId": row["id"],
        "eventType": event_type.value,
        "occurredAt": row["occurred_at"],
        "sessionId": row["session_id"],
        "runId": row["run_id"],
        "payload": payload.to_json_value(),
    }).to_json_value()
