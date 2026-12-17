from __future__ import annotations

from enum import StrEnum
from dataclasses import dataclass, field


class RunStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    WAITING_APPROVAL = "waiting_approval"
    WAITING_INPUT = "waiting_input"
    WAITING_AGENTS = "waiting_agents"
    FINALIZING = "finalizing"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    STOPPED = "stopped"
    CANCELED = "canceled"
    INTERRUPTED = "interrupted"


class RuntimeState(StrEnum):
    THINKING = "thinking"
    TOOL_EXECUTING = "tool_executing"
    WAITING_APPROVAL = "waiting_approval"
    FINALIZING = "finalizing"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELED = "canceled"


class RuntimeLifecycle(StrEnum):
    RUNNING = "running"
    DRAINING = "draining"
    QUIESCENT = "quiescent"
    CLOSED = "closed"


class SegmentStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELED = "canceled"


class StepStatus(StrEnum):
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELED = "canceled"


class ApprovalStatus(StrEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    INVALIDATED = "invalidated"
    CANCELED = "canceled"


class ToolCallStatus(StrEnum):
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELED = "canceled"


class OperationStatus(StrEnum):
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    INTERRUPTED = "interrupted"


class EventType(StrEnum):
    HOOK_SOURCES_CHANGED = "hook_sources.changed"
    GUARDRAILS_CHANGED = "guardrails.settings_changed"
    SHELL_ENVIRONMENT_CHANGED = "shell_environment.settings_changed"
    PERSONALIZATION_CHANGED = "personalization.settings_changed"
    WEB_SEARCH_CHANGED = "web_search.settings_changed"
    CHANNEL_CHANGED = "channel.changed"
    PERSONAL_CHANGED = "personal.changed"
    AUTOMATION_CHANGED = "automation.changed"
    GOAL_CHANGED = "goal.changed"
    TEAM_CHANGED = "team.changed"
    BACKGROUND_TASK_CHANGED = "background_task.changed"
    PROJECT_UPDATED = "project.updated"
    SIDEBAR_PINS_CHANGED = "sidebar.pins_changed"
    SESSION_CREATED = "session.created"
    SESSION_TITLE_UPDATED = "session.title_updated"
    SESSION_TITLE_GENERATION_STARTED = "session.title_generation_started"
    SESSION_TITLE_GENERATION_FAILED = "session.title_generation_failed"
    SESSION_HANDOFF_COMPLETED = "session.handoff_completed"
    RUN_CREATED = "run.created"
    RUN_QUEUE_CHANGED = "run.queue_changed"
    RUN_UPDATED = "run.updated"
    RUN_STATUS_CHANGED = "run.status_changed"
    SEGMENT_CREATED = "segment.created"
    SEGMENT_STATUS_CHANGED = "segment.status_changed"
    STEP_STATUS_CHANGED = "step.status_changed"
    ITEM_STARTED = "item.started"
    ITEM_UPDATED = "item.updated"
    ITEM_DELTA = "item.delta"
    ITEM_COMPLETED = "item.completed"
    APPROVAL_STATUS_CHANGED = "approval.status_changed"
    TOOL_CALL_STARTED = "tool_call.started"
    TOOL_CALL_COMPLETED = "tool_call.completed"
    FINALIZATION_STATUS_CHANGED = "finalization.status_changed"
    RECONCILIATION_REQUIRED = "reconciliation.required"
    RECONCILIATION_CLEARED = "reconciliation.cleared"
    PLUGIN_IMPORTED = "plugin.imported"
    PLUGIN_STATE_CHANGED = "plugin.state_changed"
    SKILL_STATE_CHANGED = "skill.state_changed"
    MCP_SERVER_STATE_CHANGED = "mcp_server.state_changed"
    MCP_CONNECTION_CHANGED = "mcp.connection_changed"
    MCP_TOOL_LIST_CHANGED = "mcp_tool_list.changed"
    CONTEXT_COMPACTED = "context.compacted"
    MODEL_RETRY_CHANGED = "model.retry_changed"
    INPUT_QUEUED = "input.queued"
    INPUT_INJECTED = "input.injected"
    MEMORY_CHANGED = "memory.changed"
    BROWSER_GRANT_CHANGED = "browser.grant_changed"
    BROWSER_SETTINGS_CHANGED = "browser.settings_changed"


TRANSITIONS: dict[type[StrEnum], dict[StrEnum, frozenset[StrEnum]]] = {
    RunStatus: {
        RunStatus.QUEUED: frozenset({
            RunStatus.RUNNING, RunStatus.CANCELED, RunStatus.INTERRUPTED,
        }),
        RunStatus.RUNNING: frozenset({
            RunStatus.WAITING_APPROVAL, RunStatus.WAITING_INPUT, RunStatus.WAITING_AGENTS, RunStatus.FINALIZING, RunStatus.SUCCEEDED, RunStatus.FAILED,
            RunStatus.CANCELED, RunStatus.INTERRUPTED, RunStatus.QUEUED,
        }),
        RunStatus.WAITING_AGENTS: frozenset({RunStatus.QUEUED, RunStatus.CANCELED, RunStatus.FAILED, RunStatus.INTERRUPTED}),
        RunStatus.WAITING_INPUT: frozenset({RunStatus.QUEUED, RunStatus.CANCELED, RunStatus.FAILED, RunStatus.INTERRUPTED}),
        RunStatus.WAITING_APPROVAL: frozenset({
            RunStatus.RUNNING, RunStatus.QUEUED, RunStatus.FAILED,
            RunStatus.CANCELED, RunStatus.INTERRUPTED,
        }),
        RunStatus.FINALIZING: frozenset({
            RunStatus.STOPPED,
            RunStatus.FAILED,
            RunStatus.CANCELED,
            RunStatus.INTERRUPTED,
        }),
    },
    RuntimeState: {
        RuntimeState.THINKING: frozenset({
            RuntimeState.TOOL_EXECUTING, RuntimeState.WAITING_APPROVAL,
            RuntimeState.FINALIZING, RuntimeState.COMPLETED,
            RuntimeState.FAILED, RuntimeState.CANCELED,
        }),
        RuntimeState.TOOL_EXECUTING: frozenset({
            RuntimeState.THINKING, RuntimeState.WAITING_APPROVAL,
            RuntimeState.FAILED, RuntimeState.CANCELED,
        }),
        RuntimeState.WAITING_APPROVAL: frozenset({
            RuntimeState.THINKING, RuntimeState.TOOL_EXECUTING,
            RuntimeState.FAILED, RuntimeState.CANCELED,
        }),
        RuntimeState.FINALIZING: frozenset({
            RuntimeState.COMPLETED, RuntimeState.FAILED, RuntimeState.CANCELED,
        }),
    },
    SegmentStatus: {
        SegmentStatus.QUEUED: frozenset({SegmentStatus.RUNNING, SegmentStatus.CANCELED}),
        SegmentStatus.RUNNING: frozenset({
            SegmentStatus.QUEUED, SegmentStatus.COMPLETED,
            SegmentStatus.FAILED, SegmentStatus.CANCELED,
        }),
    },
    StepStatus: {
        StepStatus.RUNNING: frozenset({StepStatus.COMPLETED, StepStatus.FAILED, StepStatus.CANCELED}),
    },
    ApprovalStatus: {
        ApprovalStatus.PENDING: frozenset({
            ApprovalStatus.APPROVED, ApprovalStatus.REJECTED,
            ApprovalStatus.INVALIDATED, ApprovalStatus.CANCELED,
        }),
    },
    ToolCallStatus: {
        ToolCallStatus.RUNNING: frozenset({
            ToolCallStatus.COMPLETED,
            ToolCallStatus.FAILED,
            ToolCallStatus.CANCELED,
        }),
    },
    OperationStatus: {
        OperationStatus.IN_PROGRESS: frozenset({OperationStatus.COMPLETED, OperationStatus.INTERRUPTED}),
    },
}


def ensure_transition(current: StrEnum, target: StrEnum) -> None:
    if type(current) is not type(target) or target not in TRANSITIONS.get(type(current), {}).get(current, ()):
        raise ValueError(f"illegal {type(current).__name__} transition")


@dataclass
class RuntimePhaseTracker:
    """Best-effort in-memory diagnostics; persisted status remains authoritative."""

    state: RuntimeState = RuntimeState.THINKING
    history: list[tuple[RuntimeState, RuntimeState, str]] = field(default_factory=list)

    def track(self, target: RuntimeState, reason: str) -> None:
        if target == self.state:
            return
        self.history.append((self.state, target, reason))
        self.state = target

    def transition(self, target: RuntimeState, reason: str) -> None:
        """Compatibility validator for callers that explicitly test phase graphs."""
        if target == self.state:
            return
        ensure_transition(self.state, target)
        self.track(target, reason)
