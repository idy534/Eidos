from __future__ import annotations

from eidos_runtime.protocol.project_workspaces import ProjectRootDto
from eidos_runtime.domain.channels import ChannelOrigin
from eidos_runtime.models.mcp_connections import RemoteMcpInfo
from eidos_runtime.domain.automation import AutomationOrigin
from eidos_runtime.domain.teams import TeamRunOrigin
from eidos_runtime.domain.goal import GoalRunOrigin

from eidos_runtime.domain.session_fork import SessionForkSource, SessionForkOrigin

from eidos_runtime.domain.run_termination import RunTermination

from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    RootModel,
    StrictInt,
    StrictStr,
    model_validator,
)
from pydantic.alias_generators import to_camel

from eidos_runtime.domain.input_reference import InputReference
from eidos_runtime.domain.hooks import HookActivity, HookBinding, PluginCompatibility, PluginHookReview
from eidos_runtime.domain.remote_connections import RemoteConnectionTarget
from eidos_runtime.domain.plugins import PluginPresentation


class ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)

    def to_json_value(self) -> dict[str, JsonValue]:
        return self.model_dump(
            mode="json", by_alias=True, exclude_none=True, exclude_defaults=True
        )

    @model_validator(mode="after")
    def json_safe_integers(self) -> "ClosedModel":
        def check(value: object) -> None:
            if isinstance(value, bool):
                return
            if isinstance(value, int) and abs(value) > 9_007_199_254_740_991:
                raise ValueError("integer exceeds JSON safe range")
            if isinstance(value, BaseModel):
                for item in value.__dict__.values():
                    check(item)
            elif isinstance(value, dict):
                for item in value.values():
                    check(item)
            elif isinstance(value, (list, tuple)):
                for item in value:
                    check(item)

        for field_value in self.__dict__.values():
            check(field_value)
        return self


class ApprovalDecisionDto(ClosedModel):
    decision: Literal["approve", "reject"]
    feedback: StrictStr | None = None

    @model_validator(mode="after")
    def reject_feedback_only(self) -> "ApprovalDecisionDto":
        if self.decision == "approve" and self.feedback is not None:
            raise ValueError("approve must not include feedback")
        if self.feedback is not None and len(self.feedback.encode("utf-8")) > 2_000:
            raise ValueError("feedback exceeds 2000 bytes")
        return self


class SessionWorktreeDto(ClosedModel):
    worktree_id: StrictStr = Field(alias="worktreeId")
    project_id: StrictStr = Field(alias="projectId")
    repository_root: StrictStr = Field(alias="repositoryRoot")
    worktree_root: StrictStr = Field(alias="worktreeRoot")
    base_ref: StrictStr = Field(alias="baseRef")
    base_commit: StrictStr = Field(alias="baseCommit")
    branch: StrictStr | None = None
    state: Literal["active", "missing", "invalid", "deleted"]




class SessionProjectDto(ClosedModel):
    id: StrictStr
    workspace_root: StrictStr = Field(alias="workspaceRoot")
    git_available: bool = Field(alias="gitAvailable")


class ProjectDto(ClosedModel):
    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["revision"] = self.revision
        return value

    revision: StrictInt = 1
    primary_root_id: StrictStr | None = Field(default=None, alias="primaryRootId")
    roots: list[ProjectRootDto] = Field(default_factory=list)
    id: StrictStr
    name: StrictStr
    workspace_root: StrictStr = Field(alias="workspaceRoot")
    git_available: bool = Field(alias="gitAvailable")
    created_at: StrictInt = Field(alias="createdAt", ge=0)
    updated_at: StrictInt = Field(alias="updatedAt", ge=0)


class SessionDto(ClosedModel):
    remote_connection: RemoteConnectionTarget | None = Field(default=None, alias="remoteConnection")
    roots: list[ProjectRootDto] = Field(default_factory=list)
    forked_from: SessionForkSource | None = Field(default=None, alias="forkedFrom")
    automation_origin: AutomationOrigin | None = Field(default=None, alias="automationOrigin")
    id: StrictStr
    workspace_root: StrictStr = Field(alias="workspaceRoot")
    execution_mode: Literal["local", "worktree"] | None = Field(
        default=None, alias="executionMode"
    )
    associated_worktree_id: StrictStr | None = Field(
        default=None, alias="associatedWorktreeId"
    )
    worktree_restore_available: bool = Field(
        default=False, alias="worktreeRestoreAvailable"
    )
    projectless: bool = Field(default=False, alias="projectless")
    project: SessionProjectDto | None = None
    worktree: SessionWorktreeDto | None = None
    title: StrictStr | None = None
    active_run_status: Literal["queued", "running", "waiting_approval", "waiting_input", "waiting_agents", "finalizing"] | None = Field(default=None, alias="activeRunStatus")
    task_status: Literal[
        "new", "in_progress", "completed", "failed", "canceled"
    ] = Field(alias="taskStatus")
    created_at: StrictInt = Field(alias="createdAt")
    updated_at: StrictInt = Field(alias="updatedAt")


class WorktreeSettingsDto(ClosedModel):
    automatic_cleanup: bool = Field(alias="automaticCleanup")
    managed_worktree_limit: StrictInt = Field(alias="managedWorktreeLimit", ge=1, le=100)
    updated_at: StrictInt = Field(alias="updatedAt")


class PluginRecordDto(ClosedModel):
    schema_version: Literal[1] = Field(alias="schemaVersion")
    id: StrictStr
    name: StrictStr
    version: StrictStr
    description: StrictStr
    content_hash: StrictStr = Field(alias="contentHash")
    enabled: bool
    status: Literal["installed", "removed"]
    installed_at: StrictInt = Field(alias="installedAt")
    updated_at: StrictInt = Field(alias="updatedAt")
    compatibility: "PluginCompatibility | None" = Field(default=None, exclude_if=lambda value: value is None)
    hook_review: "PluginHookReview | None" = Field(default=None, alias="hookReview", exclude_if=lambda value: value is None)
    presentation: PluginPresentation | None = Field(default=None, exclude_if=lambda value: value is None)


class RunPluginSnapshotDto(ClosedModel):
    id: StrictStr
    version: StrictStr
    content_hash: StrictStr = Field(alias="contentHash")


class RunExtensionSnapshotDto(ClosedModel):
    model_config = {"alias_generator": to_camel}
    schema_version: Literal[1] = Field(alias="schemaVersion")
    extension_contract_version: Literal[1] = Field(alias="extensionContractVersion")
    plugins: list[RunPluginSnapshotDto]
    hooks: list["HookBinding"] = Field(default_factory=list, exclude=True)
    # The caller chose these with run/start; the Run keeps them through recovery and children.
    allowed_tools: list[StrictStr] | None = Field(default=None, exclude=True)
    unattended: bool = Field(default=False, exclude=True)
    skill_catalog_hash: StrictStr = Field(alias="skillCatalogHash")
    mcp_config_hash: StrictStr = Field(alias="mcpConfigHash")
    excluded_skill_ids: list[StrictStr] = Field(default_factory=list, alias="excludedSkillIds")
    skill_catalog_ids: list[StrictStr] | None = Field(default=None, alias="skillCatalogIds")
    skill_lease_version: Literal[1] | None = Field(default=None, alias="skillLeaseVersion")
    # Internal restart metadata is accepted when mapping a stored Run, never
    # projected into Desktop responses or model context as an opaque payload.
    skill_catalog_snapshot_json: StrictStr | None = Field(default=None, alias="skillCatalogSnapshotJson", exclude=True)
    skill_workspace_root: StrictStr | None = Field(default=None, exclude=True)


class SkillMetadataDto(ClosedModel):
    schema_version: Literal[1] = Field(alias="schemaVersion")
    qualified_id: StrictStr = Field(alias="qualifiedId")
    name: StrictStr
    description: StrictStr
    plugin_id: StrictStr = Field(alias="pluginId")
    plugin_version: StrictStr = Field(alias="pluginVersion")
    plugin_hash: StrictStr = Field(alias="pluginHash")
    content_hash: StrictStr = Field(alias="contentHash")


class StepToolSnapshotDto(ClosedModel):
    schema_version: Literal[1] = Field(alias="schemaVersion")
    available_names: list[StrictStr] = Field(alias="availableNames")
    direct_names: list[StrictStr] = Field(alias="directNames")
    deferred_names: list[StrictStr] = Field(alias="deferredNames")
    activated_names: list[StrictStr] = Field(alias="activatedNames")
    spec_hashes: dict[StrictStr, StrictStr] = Field(alias="specHashes")
    definitions_hash: StrictStr = Field(alias="definitionsHash")
    tool_set_hash: StrictStr = Field(alias="toolSetHash")


class RuleSourceReviewDto(ClosedModel):
    absolute_path: StrictStr = Field(alias="absolutePath")
    relative_path: StrictStr = Field(alias="relativePath")
    filename: StrictStr
    content_hash: StrictStr = Field(alias="contentHash", pattern=r"^[0-9a-f]{64}$")
    byte_count: StrictInt = Field(alias="byteCount", ge=0)
    included_byte_count: StrictInt = Field(alias="includedByteCount", ge=0)
    directory_level: StrictInt = Field(alias="directoryLevel", ge=0)
    selection_reason: Literal[
        "eidos_override",
        "eidos_native",
        "compatibility_fallback",
    ] = Field(alias="selectionReason")
    truncated: bool


class ShadowedRuleReviewDto(ClosedModel):
    absolute_path: StrictStr = Field(alias="absolutePath")
    relative_path: StrictStr = Field(alias="relativePath")
    filename: StrictStr
    directory_level: StrictInt = Field(alias="directoryLevel", ge=0)
    reason: Literal["higher_precedence_candidate_selected"]


class RuleResolutionWarningDto(ClosedModel):
    code: Literal[
        "RULE_BUDGET_TRUNCATED",
        "RULE_READ_ERROR",
        "RULE_PATH_OUTSIDE_WORKSPACE",
    ]
    path: StrictStr
    message: StrictStr


class StepResolutionReviewDto(ClosedModel):
    id: StrictStr
    step_id: StrictStr = Field(alias="stepId")
    run_id: StrictStr = Field(alias="runId")
    step_ordinal: StrictInt = Field(alias="stepOrdinal", ge=1)
    snapshot_hash: StrictStr = Field(alias="snapshotHash", pattern=r"^[0-9a-f]{64}$")
    request_hash: StrictStr = Field(alias="requestHash", pattern=r"^[0-9a-f]{64}$")
    rule_snapshot_id: StrictStr = Field(alias="ruleSnapshotId")
    rule_snapshot_hash: StrictStr = Field(
        alias="ruleSnapshotHash", pattern=r"^[0-9a-f]{64}$"
    )
    rules: list[RuleSourceReviewDto]
    shadowed: list[ShadowedRuleReviewDto]
    warnings: list[RuleResolutionWarningDto]


class McpServerRecordDto(ClosedModel):
    schema_version: Literal[1] = Field(alias="schemaVersion")
    plugin_id: StrictStr = Field(alias="pluginId")
    plugin_version: StrictStr = Field(alias="pluginVersion")
    plugin_hash: StrictStr = Field(alias="pluginHash")
    server_id: StrictStr = Field(alias="serverId")
    executable: StrictStr
    remote: RemoteMcpInfo | None = Field(default=None, exclude_if=lambda value: value is None)
    cwd: StrictStr | None = None
    argv: list[StrictStr]
    env_names: list[StrictStr] = Field(alias="envNames")
    permission_profile: Literal["connector", "workspace_read", "browser"] = Field(
        alias="permissionProfile"
    )
    startup_timeout_seconds: StrictInt = Field(alias="startupTimeoutSeconds")
    tool_timeout_seconds: StrictInt = Field(alias="toolTimeoutSeconds")
    declared_enabled: bool = Field(alias="declaredEnabled")
    consented: bool
    available: bool
    error_code: StrictStr | None = Field(default=None, alias="errorCode")
    updated_at: StrictInt = Field(alias="updatedAt")


class RunDto(ClosedModel):
    goal_origin: GoalRunOrigin | None = Field(default=None, alias="goalOrigin", exclude_if=lambda value: value is None)
    team_origin: TeamRunOrigin | None = Field(default=None, alias="teamOrigin", exclude_if=lambda value: value is None)
    hook_activity: list[HookActivity] = Field(default_factory=list, alias="hookActivity", max_length=8, exclude_if=lambda value: not value)
    channel_origin: ChannelOrigin | None = Field(default=None, alias="channelOrigin")
    automation_origin: AutomationOrigin | None = Field(default=None, alias="automationOrigin")
    work_mode: Literal["execute", "plan"] = Field(default="execute", alias="workMode")
    approval_mode: Literal["manual", "auto_review", "full_access"] = Field(default="manual", alias="approvalMode")
    id: StrictStr
    session_id: StrictStr = Field(alias="sessionId")
    user_input: StrictStr | None = Field(default=None, alias="userInput")
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=256)
    remote_model_id: StrictStr | None = Field(
        default=None, alias="remoteModelId", min_length=1, max_length=256,
        exclude_if=lambda value: value is None,
    )
    status: Literal[
        "queued", "running", "waiting_approval", "waiting_input", "waiting_agents", "finalizing", "stopped",
        "succeeded", "failed", "canceled", "interrupted",
    ]
    runtime_state: Literal[
        "queued", "thinking", "tool_executing", "waiting_approval",
        "finalizing", "terminal",
    ] | None = Field(default=None, alias="runtimeState")
    allowed_actions: list[Literal["cancel", "approve", "reject"]] = Field(
        default_factory=list, alias="allowedActions"
    )
    model_step_count: StrictInt = Field(alias="modelStepCount")
    created_at: StrictInt = Field(alias="createdAt")
    started_at: StrictInt | None = Field(default=None, alias="startedAt")
    updated_at: StrictInt = Field(alias="updatedAt")
    completed_at: StrictInt | None = Field(default=None, alias="completedAt")
    error_code: StrictStr | None = Field(default=None, alias="errorCode")
    cancel_requested_at: StrictInt | None = Field(
        default=None, alias="cancelRequestedAt"
    )
    cancel_completed_at: StrictInt | None = Field(
        default=None, alias="cancelCompletedAt"
    )
    cancel_failure_code: StrictStr | None = Field(
        default=None, alias="cancelFailureCode"
    )
    stop_reason: StrictStr | None = Field(default=None, alias="stopReason")
    # The Run answered and keeps its Worker until a background command ends.
    waiting_for: Literal["background_tasks"] | None = Field(
        default=None, alias="waitingFor", exclude_if=lambda value: value is None,
    )
    termination: RunTermination | None = None
    side_effects_may_exist: bool = Field(default=False, alias="sideEffectsMayExist")
    reconciliation_required: bool = Field(
        default=False, alias="reconciliationRequired"
    )
    extension_snapshot: RunExtensionSnapshotDto | None = Field(
        default=None, alias="extensionSnapshot"
    )
    activated_tools: list[StrictStr] = Field(
        default_factory=list, alias="activatedTools"
    )


class ContextUsageSnapshotDto(ClosedModel):
    active_tokens: StrictInt = Field(alias="activeTokens", ge=0)
    context_window_tokens: StrictInt = Field(alias="contextWindowTokens", gt=0)
    percent_used: float = Field(alias="percentUsed", ge=0)
    source: Literal["provider", "estimated"]
    updated_at: StrictInt = Field(default=0, alias="updatedAt", ge=0)


class ApprovalReviewSummaryDto(ClosedModel):
    source: Literal["model", "mode", "manual", "hook"]
    decision: Literal["approve", "reject"]
    reason_code: StrictStr = Field(alias="reasonCode", min_length=1, max_length=100)
    rationale: StrictStr = Field(min_length=1, max_length=1500)
    risk: Literal["low", "medium", "high", "critical", "unknown"]
    duration_ms: StrictInt | None = Field(default=None, alias="durationMs", ge=0)


class ToolCallDto(ClosedModel):
    id: StrictStr
    item_id: StrictStr = Field(alias="itemId")
    tool_name: StrictStr = Field(alias="toolName")
    model_step_index: StrictInt = Field(alias="modelStepIndex")
    batch_order: StrictInt = Field(alias="batchOrder")
    provider_call_id: StrictStr = Field(alias="providerCallId")
    status: Literal["running", "completed", "failed", "canceled"]
    payload_kind: Literal["function", "custom"] | None = Field(
        default=None, alias="payloadKind"
    )
    arguments_json: StrictStr | None = Field(default=None, alias="argumentsJson")
    display_intent: StrictStr | None = Field(default=None, alias="displayIntent", max_length=120)
    display_command: StrictStr | None = Field(default=None, alias="displayCommand", max_length=16 * 1024)
    result_json: StrictStr | None = Field(default=None, alias="resultJson")
    approval_status: Literal["pending", "resolved", "canceled"] | None = Field(default=None, alias="approvalStatus")
    approval_decision: Literal["approve", "reject"] | None = Field(default=None, alias="approvalDecision")
    approval_feedback: StrictStr | None = Field(default=None, alias="approvalFeedback")
    approval_review: ApprovalReviewSummaryDto | None = Field(default=None, alias="approvalReview")
    change_diff: StrictStr | None = Field(default=None, alias="changeDiff")
    change_diff_bytes: StrictInt | None = Field(default=None, alias="changeDiffBytes", ge=0)
    change_diff_hash: StrictStr | None = Field(default=None, alias="changeDiffHash", pattern=r"^[0-9a-f]{64}$")
    result_bytes: StrictInt | None = Field(default=None, alias="resultBytes", ge=0)
    result_hash: StrictStr | None = Field(default=None, alias="resultHash", pattern=r"^[0-9a-f]{64}$")
    base_sha256: StrictStr | None = Field(default=None, alias="baseSha256")
    provenance: dict[str, JsonValue] | None = None
    tool_set_hash: StrictStr | None = Field(default=None, alias="toolSetHash")
    started_at: StrictInt = Field(alias="startedAt")
    completed_at: StrictInt | None = Field(default=None, alias="completedAt")




class ItemDto(ClosedModel):
    references: list[InputReference] = Field(default_factory=list)
    id: StrictStr
    session_id: StrictStr = Field(alias="sessionId")
    run_id: StrictStr = Field(alias="runId")
    ordinal: StrictInt
    model_step_index: StrictInt | None = Field(default=None, alias="modelStepIndex")
    kind: Literal["user_message", "assistant_message", "file_change", "command_execution", "tool_call"]
    status: Literal["in_progress", "completed", "failed", "declined", "canceled"]
    created_at: StrictInt = Field(alias="createdAt")
    content: StrictStr | None = None
    content_bytes: StrictInt | None = Field(default=None, alias="contentBytes", ge=0)
    content_hash: StrictStr | None = Field(default=None, alias="contentHash", pattern=r"^[0-9a-f]{64}$")
    incomplete: bool = False
    completed_at: StrictInt | None = Field(default=None, alias="completedAt")
    tool_call: ToolCallDto | None = Field(default=None, alias="toolCall")


class InheritedHistoryEntry(ClosedModel):
    item: ItemDto
    run: RunDto
    origin: SessionForkOrigin


class SearchMatchDto(ClosedModel):
    path: StrictStr
    line: StrictInt
    column: StrictInt
    preview: StrictStr


class ToolSearchHitDto(ClosedModel):
    name: StrictStr
    description: StrictStr
    provenance: dict[str, JsonValue]
    score: StrictInt


class WorkspaceExecutableDto(ClosedModel):
    name: StrictStr
    path: StrictStr
    version: StrictStr


class WorkspacePythonPackageDto(ClosedModel):
    name: StrictStr
    import_name: StrictStr = Field(alias="importName")
    version: StrictStr


class ToolResultDataDto(ClosedModel):
    path: StrictStr | None = None
    paths: list[StrictStr] | None = None
    content: StrictStr | None = None
    size_bytes: StrictInt | None = Field(default=None, alias="sizeBytes")
    sha256: StrictStr | None = None
    base_sha256: StrictStr | None = Field(default=None, alias="baseSha256")
    truncated: bool | None = None
    truncation_reason: StrictStr | None = Field(default=None, alias="truncationReason")
    matches: list[SearchMatchDto] | None = None
    scanned_bytes: StrictInt | None = Field(default=None, alias="scannedBytes")
    start_line: StrictInt | None = Field(default=None, alias="startLine")
    end_line: StrictInt | None = Field(default=None, alias="endLine")
    next_line: StrictInt | None = Field(default=None, alias="nextLine")
    exit_code: StrictInt | None = Field(default=None, alias="exitCode")
    stdout: StrictStr | None = None
    stderr: StrictStr | None = None
    termination: StrictStr | None = None
    duration_ms: StrictInt | None = Field(default=None, alias="durationMs")
    qualified_id: StrictStr | None = Field(default=None, alias="qualifiedId")
    resource_path: StrictStr | None = Field(default=None, alias="resourcePath")
    content_hash: StrictStr | None = Field(default=None, alias="contentHash")
    plugin_id: StrictStr | None = Field(default=None, alias="pluginId")
    plugin_version: StrictStr | None = Field(default=None, alias="pluginVersion")
    plugin_hash: StrictStr | None = Field(default=None, alias="pluginHash")
    text: StrictStr | None = None
    structured_content: dict[str, JsonValue] | None = Field(
        default=None, alias="structuredContent"
    )
    is_error: bool | None = Field(default=None, alias="isError")
    hits: list[ToolSearchHitDto] | None = None
    total_matches: StrictInt | None = Field(default=None, alias="totalMatches")
    command_outcome: StrictStr | None = Field(default=None, alias="commandOutcome")
    workspace_changed: bool | None = Field(default=None, alias="workspaceChanged")
    workspace_diff_hash: StrictStr | None = Field(
        default=None, alias="workspaceDiffHash"
    )
    workspace_manifest_complete: bool | None = Field(
        default=None, alias="workspaceManifestComplete"
    )
    workspace_manifest_truncated: bool | None = Field(
        default=None, alias="workspaceManifestTruncated"
    )
    workspace_diff_incomplete: bool | None = Field(
        default=None, alias="workspaceDiffIncomplete"
    )
    created: list[StrictStr] | None = None
    modified: list[StrictStr] | None = None
    deleted: list[StrictStr] | None = None
    source: StrictStr | None = None
    python_path: list[StrictStr] | None = Field(default=None, alias="pythonPath")
    python_packages: list[WorkspacePythonPackageDto] | None = Field(
        default=None, alias="pythonPackages"
    )
    executables: list[WorkspaceExecutableDto] | None = None


class ToolResultDto(ClosedModel):
    tool_contract_version: Literal[1] = Field(alias="toolContractVersion")
    schema_version: Literal[1] = Field(alias="schemaVersion")
    tool_name: StrictStr = Field(alias="toolName")
    outcome: Literal["success", "error", "skipped", "rejected", "interrupted", "unavailable", "declined"]
    code: StrictStr
    summary: StrictStr
    data: ToolResultDataDto
    side_effects_may_exist: bool = Field(alias="sideEffectsMayExist")
    reconciliation_required: bool = Field(default=False, alias="reconciliationRequired")


class EventEnvelopeDto(ClosedModel):
    event_contract_version: Literal[1] = Field(alias="eventContractVersion")
    event_id: StrictInt = Field(alias="eventId")
    event_type: StrictStr = Field(alias="eventType")
    occurred_at: StrictInt = Field(alias="occurredAt")
    session_id: StrictStr | None = Field(default=None, alias="sessionId")
    run_id: StrictStr | None = Field(default=None, alias="runId")
    payload: dict[str, JsonValue]


class JsonRpcRequestDto(ClosedModel):
    jsonrpc: Literal["2.0"]
    id: StrictStr
    method: StrictStr
    params: JsonValue


class JsonRpcErrorDto(ClosedModel):
    code: StrictInt
    message: StrictStr
    data: dict[str, JsonValue] | None = None


class JsonRpcSuccessDto(ClosedModel):
    jsonrpc: Literal["2.0"]
    id: StrictStr
    result: dict[str, JsonValue]


class JsonRpcFailureDto(ClosedModel):
    jsonrpc: Literal["2.0"]
    id: StrictStr | None
    error: JsonRpcErrorDto


JsonRpcResponseDto = Annotated[JsonRpcSuccessDto | JsonRpcFailureDto, Field(union_mode="left_to_right")]


class JsonRpcResponse(RootModel[JsonRpcResponseDto]):
    model_config = ConfigDict(strict=True)

    def to_json_value(self) -> dict[str, JsonValue]:
        return self.root.model_dump(mode="json", by_alias=True, exclude_none=False)
