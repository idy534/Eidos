"""Strict request and result DTOs for public JSON-RPC business methods.

The protocol registry deliberately knows these DTOs instead of accepting one
object-shaped catch-all model.  Result DTOs remain wire-shaped at this boundary
because several established desktop responses have nested compatibility
records; each public method nevertheless owns a distinct validation type.
"""

from __future__ import annotations

from eidos_runtime.domain.approval_policy import ApprovalMode, FULL_ACCESS_WARNING_VERSION

import uuid
from pathlib import Path
import re
from typing import ClassVar, Literal

from eidos_runtime.domain.input_reference import InputReferenceId
from eidos_runtime.domain.remote_connections import RemoteConnectionId
from eidos_runtime.domain.context_management import ContextCompactionActivity
from eidos_runtime.domain.model_retry import ModelRetryActivity
from eidos_runtime.domain.todos import TodoListSnapshot
from eidos_runtime.domain.tool_allowlist import MAX_ALLOWED_TOOL_PATTERNS, tool_allowed, validate_tool_patterns
from eidos_runtime.model.config import CustomModelSettings, QoderModelSettings

from pydantic import Field, JsonValue, StrictInt, StrictStr
from pydantic import field_validator, model_validator
from pydantic.alias_generators import to_camel

from eidos_runtime.protocol.schemas import (
    ClosedModel,
    SkillMetadataDto,
    ContextUsageSnapshotDto,
    EventEnvelopeDto,
    ItemDto,
    InheritedHistoryEntry,
    McpServerRecordDto,
    PluginRecordDto,
    ProjectDto,
    RunDto,
    SessionDto,
    SessionWorktreeDto,
    WorktreeSettingsDto,
    StepResolutionReviewDto,
)


ModelReasoningSelection = Literal[
    "none", "thinking", "low", "medium", "high", "xhigh", "max"
]


class MethodRequestDto(ClosedModel):
    """Base type for a method-specific request DTO."""


class MethodResultDto(ClosedModel):
    """Closed base for concrete method-specific response objects."""

    @property
    def root(self) -> dict[str, JsonValue]:
        """Compatibility view for application tests during the DTO migration."""

        return self.to_json_value()


class _CanonicalIdRequest(MethodRequestDto):
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ()

    @model_validator(mode="after")
    def _validate_canonical_ids(self) -> "_CanonicalIdRequest":
        for field_name in self._canonical_id_fields:
            value = getattr(self, field_name)
            if value is None:
                continue
            try:
                if str(uuid.UUID(value)) != value:
                    raise ValueError
            except ValueError as error:
                raise ValueError(f"{field_name} must be a canonical UUID") from error
        return self


class _ProjectBoundSessionRequest(MethodRequestDto):
    session_id: StrictStr = Field(alias="sessionId")
    project_id: StrictStr | None = Field(
        default=None, alias="projectId", min_length=1, max_length=256
    )

    @model_validator(mode="after")
    def _validate_workspace_session_id(self) -> "_ProjectBoundSessionRequest":
        value = self.session_id.removeprefix("draft-")
        try:
            if str(uuid.UUID(value)) != value:
                raise ValueError
        except ValueError as error:
            raise ValueError(
                "session_id must be a canonical UUID or draft UUID"
            ) from error
        if self.session_id.startswith("draft-") and not self.project_id:
            raise ValueError("draft workspace requires a project binding")
        return self


class _WorkspaceSessionRequest(_ProjectBoundSessionRequest):
    workspace_root: StrictStr | None = Field(
        default=None, alias="workspaceRoot", min_length=1, max_length=4096
    )


class InterfaceLanguageRequest(MethodRequestDto):
    """The language of the desktop interface, used for text the Runtime writes itself."""

    language: Literal["zh-CN", "en"]


class InterfaceLanguageResponse(MethodResultDto):
    language: Literal["zh-CN", "en"]


class _OperationRequest(_CanonicalIdRequest):
    operation_id: StrictStr | None = Field(default=None, alias="operationId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id",)


def _include_detached_worktree_branch(
    value: dict[str, JsonValue], worktree: SessionWorktreeDto | None
) -> None:
    if worktree is None or worktree.branch is not None:
        return
    worktree_value = value.get("worktree")
    if isinstance(worktree_value, dict):
        worktree_value["branch"] = None


class _GitRootRequest(MethodRequestDto):
    root_id: StrictStr | None = Field(default=None, alias="rootId", min_length=1, max_length=256)


class SessionCreateRequestDto(_OperationRequest):
    remote_connection_id: RemoteConnectionId | None = Field(default=None, alias="remoteConnectionId")
    project_id: StrictStr | None = Field(default=None, alias="projectId", min_length=1, max_length=256)
    workspace_name_hint: StrictStr | None = Field(
        default=None, alias="workspaceNameHint", max_length=512
    )
    workspace_root: StrictStr | None = Field(
        default=None, alias="workspaceRoot", min_length=1, max_length=4096
    )
    execution_mode: Literal["local", "worktree"] = Field(
        default="local", alias="executionMode"
    )
    base_ref: StrictStr | None = Field(
        default=None, alias="baseRef", min_length=1, max_length=4096
    )
    include_local_changes: bool = Field(
        default=False, alias="includeLocalChanges"
    )


class SessionCreateBranchRequestDto(_OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    branch: StrictStr = Field(min_length=1, max_length=4096)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class _SessionGitBranchRequest(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    branch: StrictStr = Field(min_length=1, max_length=4096)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionGitSwitchBranchRequestDto(_SessionGitBranchRequest, _ProjectBoundSessionRequest):
    expected_branch: StrictStr | None = Field(
        default=None, alias="expectedBranch", min_length=1, max_length=4096
    )
    expected_head: StrictStr | None = Field(
        default=None, alias="expectedHead", min_length=1, max_length=4096
    )
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id",)

    @model_validator(mode="after")
    def _validate_branch_target(self) -> "SessionGitSwitchBranchRequestDto":
        expected = {"expected_branch", "expected_head"}
        if self.session_id.startswith("draft-"):
            if self.root_id is None or not expected.issubset(self.model_fields_set):
                raise ValueError("draft branch switch requires rootId and observed Git state")
        elif self.project_id is not None or expected.intersection(self.model_fields_set):
            raise ValueError("project binding and observed Git state are for draft branch switches")
        return self


class SessionGitCreateBranchRequestDto(_SessionGitBranchRequest):
    pass


class GitContextRequestDto(MethodRequestDto):
    workspace_root: StrictStr | None = Field(
        default=None, alias="workspaceRoot", min_length=1, max_length=4096
    )
    project_id: StrictStr | None = Field(
        default=None, alias="projectId", min_length=1, max_length=256
    )
    root_id: StrictStr | None = Field(
        default=None, alias="rootId", min_length=1, max_length=256
    )

    @model_validator(mode="after")
    def _validate_git_context_target(self) -> "GitContextRequestDto":
        if self.workspace_root is not None:
            if self.project_id is not None or self.root_id is not None:
                raise ValueError("workspaceRoot cannot be combined with a project binding")
        elif self.project_id is None or self.root_id is None:
            raise ValueError("project Git context requires projectId and rootId")
        return self


class ProjectListRequestDto(MethodRequestDto):
    pass


class ProjectCreateRequestDto(_OperationRequest):
    name: StrictStr | None = Field(default=None, max_length=120)
    workspace_root: StrictStr = Field(
        alias="workspaceRoot", min_length=1, max_length=4096
    )

    @field_validator("name")
    @classmethod
    def _normalize_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip() or None


class ProjectDeleteRequestDto(_OperationRequest):
    project_id: StrictStr = Field(alias="projectId", min_length=1, max_length=256)


class SessionListRequestDto(MethodRequestDto):
    limit: StrictInt = Field(default=50, ge=1, le=200)
    cursor: StrictStr | None = None


class SessionReadRequestDto(_CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    item_limit: StrictInt = Field(default=200, alias="itemLimit", ge=1, le=500)
    before_item_id: StrictStr | None = Field(default=None, alias="beforeItemId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id", "before_item_id")


class ToolTextReadRequestDto(_CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    tool_call_id: StrictStr = Field(alias="toolCallId")
    field: Literal["diff", "result", "content"]
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    offset: StrictInt = Field(default=0, ge=0, le=9_007_199_254_740_991)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id", "tool_call_id")


class ToolContentReadRequestDto(_CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    tool_call_id: StrictStr = Field(alias="toolCallId")
    index: StrictInt = Field(ge=0, le=31)
    sha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    offset: StrictInt = Field(default=0, ge=0, le=10 * 1024 * 1024)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id", "tool_call_id")


class SessionGitStatusRequestDto(_GitRootRequest, _ProjectBoundSessionRequest):
    pass


class SessionGitDiffRequestDto(_GitRootRequest, _ProjectBoundSessionRequest):
    scope: Literal["head", "baseline"] = "head"
    compare_ref: StrictStr | None = Field(
        default=None, alias="compareRef", min_length=1, max_length=4096
    )
    path: StrictStr | None = Field(default=None, min_length=1, max_length=4096)

    @field_validator("path")
    @classmethod
    def _validate_path(cls, value: str | None) -> str | None:
        return None if value is None else _git_relative_path(value)


class WorkspaceListDirectoryRequestDto(_WorkspaceSessionRequest):
    path: StrictStr = Field(default=".", min_length=1, max_length=4096)
    limit: StrictInt = Field(default=500, ge=1, le=2_000)


class WorkspaceFindFilesRequestDto(_WorkspaceSessionRequest):
    query: StrictStr = Field(default="", max_length=256)
    limit: StrictInt = Field(default=100, ge=1, le=500)


class WorkspaceReadFilePreviewRequestDto(_WorkspaceSessionRequest):
    path: StrictStr = Field(min_length=1, max_length=4096)


class WorkspaceReadAssetRequestDto(WorkspaceReadFilePreviewRequestDto):
    offset: StrictInt = Field(default=0, ge=0, le=32 * 1024 * 1024)
    version: StrictStr | None = Field(default=None, min_length=64, max_length=64)
    execution_root: StrictStr = Field(alias="executionRoot", min_length=1, max_length=4096)
    workspace_version: StrictStr | None = Field(default=None, alias="workspaceVersion", pattern="^[a-f0-9]{64}$")


class WorkspaceReadAssetResponseDto(MethodResultDto):
    workspace_version: StrictStr = Field(alias="workspaceVersion")
    data: StrictStr
    version: StrictStr
    mime_type: StrictStr = Field(alias="mimeType")
    size_bytes: StrictInt = Field(alias="sizeBytes", ge=0)
    next_offset: StrictInt = Field(alias="nextOffset", ge=0)
    complete: bool


class _SessionGitPathsRequest(_GitRootRequest, _OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    paths: list[StrictStr] = Field(min_length=1, max_length=512)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )

    @field_validator("paths")
    @classmethod
    def _validate_paths(cls, values: list[str]) -> list[str]:
        normalized = [_git_relative_path(value) for value in values]
        if len(set(normalized)) != len(normalized):
            raise ValueError("Git paths must be unique")
        return normalized


class SessionGitStageRequestDto(_SessionGitPathsRequest):
    pass


class SessionGitUnstageRequestDto(_SessionGitPathsRequest):
    pass


class SessionGitDiscardRequestDto(_SessionGitPathsRequest):
    pass


class SessionGitStageHunkRequestDto(_GitRootRequest, _OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    patch: StrictStr = Field(min_length=1, max_length=262_144)
    reverse: bool = False
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )

    @field_validator("patch")
    @classmethod
    def _validate_patch(cls, value: str) -> str:
        if "\x00" in value or "@@" not in value:
            raise ValueError("Git patch is invalid")
        return value


class SessionGitSuggestCommitMessageRequestDto(_GitRootRequest, _CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    include_unstaged: bool = Field(default=True, alias="includeUnstaged")
    model_id: StrictStr | None = Field(
        default=None, alias="modelId", min_length=1, max_length=256
    )
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id",)


class SessionGitCommitRequestDto(_GitRootRequest, _OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    message: StrictStr = Field(min_length=1, max_length=65536)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )

    @field_validator("message")
    @classmethod
    def _validate_message(cls, value: str) -> str:
        if not value.strip() or "\x00" in value:
            raise ValueError("Git commit message is invalid")
        return value


class SessionGitRemoteStatusRequestDto(_GitRootRequest, _CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id",)


class SessionGitFetchRequestDto(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    remote: StrictStr | None = Field(default=None, min_length=1, max_length=255)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionGitPullRequestDto(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionGitPushRequestDto(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    remote: StrictStr | None = Field(default=None, min_length=1, max_length=255)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionGitMergeRequestDto(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    target: StrictStr = Field(min_length=1, max_length=1024)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )

    @field_validator("target")
    @classmethod
    def _validate_target(cls, value: str) -> str:
        if "\x00" in value or value.startswith("-"):
            raise ValueError("Git merge target is invalid")
        return value


class SessionGitMergeAbortRequestDto(_GitRootRequest, _OperationRequest):
    operation_id: StrictStr = Field(alias="operationId")
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionGitRebaseRequestDto(SessionGitMergeRequestDto):
    pass


class SessionGitRebaseContinueRequestDto(SessionGitMergeAbortRequestDto):
    pass


class SessionGitRebaseAbortRequestDto(SessionGitMergeAbortRequestDto):
    pass


def _git_relative_path(value: str) -> str:
    path = Path(value)
    if (
        not value
        or "\x00" in value
        or path.is_absolute()
        or any(part in {"", ".", "..", ".git"} for part in path.parts)
    ):
        raise ValueError("Git path must be workspace-relative")
    return value


class SessionRenameRequestDto(_OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    title: StrictStr
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id", "session_id")


class SessionDeleteRequestDto(_OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id", "session_id")


class SessionHandoffRequestDto(_OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    target: Literal["local", "worktree"]
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SessionRestoreWorktreeRequestDto(_OperationRequest):
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = (
        "operation_id",
        "session_id",
    )


class SettingsReadRequestDto(MethodRequestDto):
    pass


class SettingsUpdateRequestDto(MethodRequestDto):
    automatic_cleanup: bool = Field(alias="automaticCleanup")
    managed_worktree_limit: StrictInt = Field(
        alias="managedWorktreeLimit", ge=1, le=100
    )


class EventListRequestDto(_CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    after_event_id: StrictInt = Field(default=0, alias="afterEventId", ge=0)
    limit: StrictInt = Field(default=200, ge=1, le=500)
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id",)


class RunStartRequestDto(_OperationRequest):
    model_config = {"alias_generator": to_camel}
    work_mode: Literal["execute", "plan"] = Field(default="execute", alias="workMode")
    goal_mode: bool = Field(default=False, alias="goalMode")
    team_mode: bool = Field(default=False, alias="teamMode")
    goal_revision: int | None = Field(default=None, alias="goalRevision", ge=1, le=9_007_199_254_740_991)
    plan_id: str | None = Field(default=None, alias="planId")
    plan_revision: int | None = Field(default=None, alias="planRevision", ge=1)
    references: list[InputReferenceId] = Field(default_factory=list, max_length=20)
    approval_mode: ApprovalMode = Field(default="manual", alias="approvalMode")
    full_access_confirmation: Literal["full-access-v1"] | None = Field(
        default=None, alias="fullAccessConfirmation"
    )
    remote_full_access_connection_id: RemoteConnectionId | None = Field(
        default=None, alias="remoteFullAccessConnectionId"
    )
    session_id: StrictStr = Field(alias="sessionId")
    user_input: StrictStr = Field(alias="userInput", max_length=64 * 1024)
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=256)
    reasoning_selection: ModelReasoningSelection | None = Field(
        default=None, alias="reasoningSelection"
    )
    allowed_tools: list[StrictStr] | None = Field(default=None, max_length=MAX_ALLOWED_TOOL_PATTERNS)
    # Nobody can answer questions while the Run works, as under eidos exec.
    unattended: bool = False
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id", "session_id")

    @field_validator("allowed_tools")
    @classmethod
    def _validate_allowed_tools(cls, value: list[str] | None) -> list[str] | None:
        return None if value is None else validate_tool_patterns(value)

    @model_validator(mode="after")
    def _validate_model_selector(self) -> "RunStartRequestDto":
        super()._validate_canonical_ids()
        if self.approval_mode == "full_access" and self.full_access_confirmation != FULL_ACCESS_WARNING_VERSION:
            raise ValueError("full access requires explicit confirmation")
        if self.approval_mode != "full_access" and (
            self.full_access_confirmation is not None or self.remote_full_access_connection_id is not None
        ):
            raise ValueError("full access confirmation does not match approval mode")
        if not self.user_input.strip() and not self.references:
            raise ValueError("userInput must not be blank")
        if self.goal_mode and (self.work_mode != "execute" or self.plan_id is not None or self.plan_revision is not None):
            raise ValueError("goal mode and plan mode are mutually exclusive")
        if self.team_mode and (self.work_mode != "execute" or self.plan_id is not None or self.plan_revision is not None):
            raise ValueError("team mode excludes plan mode")
        if self.goal_mode and (not self.user_input.strip() or len(self.user_input) > 4000):
            raise ValueError("goal requires 1 to 4000 characters of input")
        if self.goal_revision is not None and (self.work_mode != "execute" or self.plan_id is not None or self.plan_revision is not None):
            raise ValueError("goal continuation and plan mode are mutually exclusive")
        if (self.work_mode == "plan" and self.allowed_tools is not None
                and not tool_allowed("write_plan", tuple(self.allowed_tools))):
            raise ValueError("plan mode needs write_plan in allowedTools")
        return self


class RunCancelRequestDto(_OperationRequest):
    run_id: StrictStr = Field(alias="runId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id", "run_id")


class RunResumeRequestDto(_OperationRequest):
    run_id: StrictStr = Field(alias="runId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("operation_id", "run_id")


class ContextUsageRequestDto(_CanonicalIdRequest):
    run_id: StrictStr = Field(alias="runId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("run_id",)


class ContextDetailsRequestDto(ContextUsageRequestDto):
    pass


class ContextCompactRequestDto(ContextUsageRequestDto):
    pass


class ModelPresetsRequestDto(MethodRequestDto):
    pass


class ModelListRequestDto(MethodRequestDto):
    pass


class ModelCreateRequestDto(MethodRequestDto):
    provider: StrictStr = Field(min_length=1, max_length=64)
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=256)
    api_key: StrictStr = Field(default="", alias="apiKey", max_length=512, repr=False)
    custom: CustomModelSettings | None = None
    qoder: QoderModelSettings | None = None
    # False keeps the configuration and its key in Runtime memory only (CLI).
    persist: bool = True


class ModelUpdateRequestDto(MethodRequestDto):
    id: StrictStr = Field(min_length=1, max_length=256)
    provider: StrictStr = Field(min_length=1, max_length=64)
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=256)
    api_key: StrictStr | None = Field(default=None, alias="apiKey", max_length=512)
    custom: CustomModelSettings | None = None
    qoder: QoderModelSettings | None = None


class ModelDeleteRequestDto(MethodRequestDto):
    id: StrictStr = Field(min_length=1, max_length=256)


class ModelReorderRequestDto(MethodRequestDto):
    model_config = {"alias_generator": to_camel}
    model_ids: list[StrictStr] = Field(max_length=512)

    @field_validator("model_ids")
    @classmethod
    def _validate_model_ids(cls, value: list[str]) -> list[str]:
        for item in value:
            if not item or len(item) > 256:
                raise ValueError("each model ID must be between 1 and 256 characters")
        return value


class PluginListRequestDto(MethodRequestDto):
    pass


class PluginImportRequestDto(_OperationRequest):
    source_path: StrictStr = Field(alias="sourcePath", min_length=1, max_length=4096)

    @field_validator("source_path")
    @classmethod
    def _validate_absolute_path(cls, value: str) -> str:
        if not value.startswith("/"):
            raise ValueError("sourcePath must be absolute")
        return value


class PluginSetEnabledRequestDto(_OperationRequest):
    plugin_id: StrictStr = Field(alias="pluginId", min_length=1)
    enabled: bool


class PluginRemoveRequestDto(_OperationRequest):
    plugin_id: StrictStr = Field(alias="pluginId", min_length=1)


class PluginSetHookTrustRequestDto(_OperationRequest):
    plugin_id: StrictStr = Field(alias="pluginId", min_length=1, max_length=64)
    content_hash: StrictStr = Field(alias="contentHash", pattern=r"^[0-9a-f]{64}$")
    trusted: bool


class PluginActivateRequestDto(_OperationRequest):
    """Enable the reviewed version and grant its Hook trust and local MCP consent."""

    plugin_id: StrictStr = Field(alias="pluginId", min_length=1, max_length=64)
    content_hash: StrictStr = Field(alias="contentHash", pattern=r"^[0-9a-f]{64}$")


class _ProjectSkillScopeRequestDto(MethodRequestDto):
    """With a Session, or a draft bound to a Project, adds its project Skills."""

    model_config = {"alias_generator": to_camel}
    session_id: StrictStr | None = Field(default=None, min_length=1, max_length=128)
    project_id: StrictStr | None = Field(default=None, min_length=1, max_length=256)


class SkillListRequestDto(_ProjectSkillScopeRequestDto):
    pass


class SkillSetEnabledRequestDto(MethodRequestDto):
    qualified_id: StrictStr = Field(alias="qualifiedId", min_length=1, max_length=256)
    enabled: bool


class _SkillIdRequestDto(MethodRequestDto):
    qualified_id: StrictStr = Field(alias="qualifiedId", min_length=1)


class SkillDetailRequestDto(_SkillIdRequestDto, _ProjectSkillScopeRequestDto):
    pass


class SkillRemoveRequestDto(_SkillIdRequestDto):
    pass


class McpListRequestDto(MethodRequestDto):
    pass


class McpSetEnabledRequestDto(_OperationRequest):
    plugin_id: StrictStr = Field(alias="pluginId", min_length=1)
    server_id: StrictStr = Field(alias="serverId", min_length=1)
    enabled: bool
    consent: bool

    @field_validator("consent")
    @classmethod
    def _require_consent(cls, value: bool) -> bool:
        if value is not True:
            raise ValueError("consent must be true")
        return value


class McpCreateRequestDto(_OperationRequest):
    server_id: StrictStr = Field(alias="serverId", min_length=1, max_length=64)
    executable: StrictStr = Field(min_length=1, max_length=1024)
    argv: list[StrictStr] = Field(default_factory=list, max_length=64)
    env: dict[StrictStr, StrictStr] = Field(default_factory=dict, max_length=64)
    env_names: list[StrictStr] = Field(default_factory=list, alias="envNames", max_length=64)
    cwd: StrictStr | None = Field(default=None, max_length=4096)
    permission_profile: Literal["connector", "workspace_read"] = Field(
        alias="permissionProfile"
    )
    startup_timeout_seconds: StrictInt = Field(
        default=15, alias="startupTimeoutSeconds", ge=1, le=60
    )
    tool_timeout_seconds: StrictInt = Field(
        default=60, alias="toolTimeoutSeconds", ge=1, le=600
    )

    @model_validator(mode="after")
    def validate_values(self) -> "McpCreateRequestDto":
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", self.server_id):
            raise ValueError("invalid server id")
        if any(
            "\x00" in value or "\n" in value or "\r" in value
            or len(value.encode("utf-8")) > 4096
            for value in [self.executable, *self.argv]
        ):
            raise ValueError("invalid command")
        if len(set(self.env_names)) != len(self.env_names) or any(
            not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", value)
            for value in self.env_names
        ):
            raise ValueError("invalid environment names")
        if any(
            not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", name)
            or "\x00" in value
            or len(value.encode("utf-8")) > 4096
            for name, value in self.env.items()
        ):
            raise ValueError("invalid environment")
        if self.cwd and not self.cwd.startswith(("/", "~")):
            raise ValueError("cwd must be absolute")
        return self


class McpUpdateRequestDto(McpCreateRequestDto):
    pass


class McpRemoveRequestDto(_OperationRequest):
    server_id: StrictStr = Field(alias="serverId", min_length=1, max_length=64)

    @field_validator("server_id")
    @classmethod
    def validate_server_id(cls, value: str) -> str:
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", value):
            raise ValueError("invalid server id")
        return value


class ExtensionReadRequestDto(MethodRequestDto):
    pass


class ExtensionReadEventsRequestDto(MethodRequestDto):
    after_event_id: StrictInt = Field(default=0, alias="afterEventId", ge=0)
    limit: StrictInt = Field(default=200, ge=1, le=500)


class _SessionResponseDto(MethodResultDto, SessionDto):
    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        _include_detached_worktree_branch(value, self.worktree)
        if self.execution_mode is not None:
            value["executionMode"] = self.execution_mode
        return value


class SessionCreateResponseDto(_SessionResponseDto):
    pass


class SessionCreateBranchResponseDto(MethodResultDto):
    session_id: StrictStr = Field(alias="sessionId")
    worktree_id: StrictStr = Field(alias="worktreeId")
    branch: StrictStr
    head: StrictStr


class SessionListResponseDto(MethodResultDto):
    items: list[SessionDto]
    next_cursor: StrictStr | None = Field(default=None, alias="nextCursor")

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        for item, item_value in zip(self.items, value.get("items", []), strict=True):
            if isinstance(item_value, dict):
                _include_detached_worktree_branch(item_value, item.worktree)
                if item.execution_mode is not None:
                    item_value["executionMode"] = item.execution_mode
        return value


class ProjectListResponseDto(MethodResultDto):
    items: list[ProjectDto]

    def to_json_value(self) -> dict[str, JsonValue]:
        return {"items": [project.to_json_value() for project in self.items]}


class ProjectCreateResponseDto(MethodResultDto, ProjectDto):
    pass


class ProjectDeleteResponseDto(MethodResultDto):
    deleted_project_id: StrictStr = Field(alias="deletedProjectId")


class ToolTextReadResponseDto(MethodResultDto):
    content: StrictStr
    next_offset: StrictInt = Field(alias="nextOffset", ge=0, le=9_007_199_254_740_991)
    total_characters: StrictInt = Field(alias="totalCharacters", ge=0, le=9_007_199_254_740_991)
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")


class ToolContentReadResponseDto(MethodResultDto):
    data: StrictStr
    mime_type: StrictStr = Field(alias="mimeType", pattern=r"^image/(png|jpeg)$")
    size_bytes: StrictInt = Field(alias="sizeBytes", ge=1, le=10 * 1024 * 1024)
    next_offset: StrictInt = Field(alias="nextOffset", ge=0, le=10 * 1024 * 1024)
    complete: bool
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")


class DeclaredOutputSummaryDto(ClosedModel):
    path: StrictStr = Field(min_length=1, max_length=512)
    execution_root: StrictStr = Field(alias="executionRoot", min_length=1, max_length=4096)
    version: StrictStr = Field(pattern=r"^[a-f0-9]{64}$")
    size_bytes: StrictInt = Field(alias="sizeBytes", ge=0)
    run_id: StrictStr = Field(alias="runId", min_length=1)
    item_id: StrictStr = Field(alias="itemId", min_length=1)
    title: StrictStr | None = Field(default=None, min_length=1, max_length=120)


class SessionReadResponseDto(MethodResultDto):
    inherited_history: list[InheritedHistoryEntry] | None = Field(default=None, alias="inheritedHistory")
    session: SessionDto
    runs: list[RunDto]
    items: list[ItemDto]
    step_resolutions: list[StepResolutionReviewDto] = Field(alias="stepResolutions")
    previous_item_id: StrictStr | None = Field(default=None, alias="previousItemId")
    through_event_id: StrictInt | None = Field(default=None, alias="throughEventId")
    context_compactions: list[ContextCompactionActivity] = Field(default_factory=list, alias="contextCompactions")
    model_retries: list[ModelRetryActivity] = Field(default_factory=list, alias="modelRetries")
    declared_outputs: list[DeclaredOutputSummaryDto] | None = Field(default=None, alias="declaredOutputs")
    current_todo_list: TodoListSnapshot | None = Field(default=None, alias="currentTodoList")

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        session_value = value.get("session")
        if isinstance(session_value, dict):
            _include_detached_worktree_branch(session_value, self.session.worktree)
            if self.session.execution_mode is not None:
                session_value["executionMode"] = self.session.execution_mode
        return value


class SessionGitStatusResponseDto(MethodResultDto):
    worktree_id: StrictStr | None = Field(default=None, alias="worktreeId")
    branch: StrictStr | None = None
    head: StrictStr
    base_ref: StrictStr | None = Field(default=None, alias="baseRef")
    base_commit: StrictStr | None = Field(default=None, alias="baseCommit")
    dirty: bool
    staged_count: StrictInt = Field(alias="stagedCount", ge=0)
    unstaged_count: StrictInt = Field(alias="unstagedCount", ge=0)
    untracked_count: StrictInt = Field(alias="untrackedCount", ge=0)
    conflict_count: StrictInt = Field(alias="conflictCount", ge=0)
    staged_files: list[StrictStr] = Field(alias="stagedFiles")
    unstaged_files: list[StrictStr] = Field(alias="unstagedFiles")
    untracked_files: list[StrictStr] = Field(alias="untrackedFiles")
    conflict_files: list[StrictStr] = Field(alias="conflictFiles")
    observed_at: StrictInt = Field(alias="observedAt", ge=0)

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["worktreeId"] = self.worktree_id
        value["branch"] = self.branch
        value["baseRef"] = self.base_ref
        value["baseCommit"] = self.base_commit
        return value


class GitContextResponseDto(MethodResultDto):
    git_available: bool = Field(alias="gitAvailable")
    current_branch: StrictStr | None = Field(alias="currentBranch")
    head: StrictStr | None
    branches: list[StrictStr]
    dirty: bool
    changed_file_count: StrictInt = Field(alias="changedFileCount", ge=0)
    repository_root: StrictStr | None = Field(default=None, alias="repositoryRoot")
    switch_blocked_reason: Literal["dirty", "busy", "operation", "unborn"] | None = Field(
        default=None, alias="switchBlockedReason"
    )
    occupied_branches: list[StrictStr] | None = Field(default=None, alias="occupiedBranches")

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["currentBranch"] = self.current_branch
        value["head"] = self.head
        value["dirty"] = self.dirty
        value["changedFileCount"] = self.changed_file_count
        return value


class SessionGitFileStatDto(ClosedModel):
    path: StrictStr
    additions: StrictInt = Field(ge=0)
    deletions: StrictInt = Field(ge=0)
    stats_incomplete: bool = Field(alias="statsIncomplete")


class SessionGitDiffResponseDto(MethodResultDto):
    scope: Literal["head", "baseline"]
    compare_ref: StrictStr | None = Field(default=None, alias="compareRef")
    base_commit: StrictStr | None = Field(default=None, alias="baseCommit")
    head: StrictStr
    dirty: bool
    changed_files: list[StrictStr] = Field(alias="changedFiles")
    unified_diff: StrictStr = Field(alias="unifiedDiff")
    diff_hash: StrictStr = Field(alias="diffHash", min_length=64, max_length=64)
    truncated: bool
    additions: StrictInt = Field(ge=0)
    deletions: StrictInt = Field(ge=0)
    stats_incomplete: bool = Field(alias="statsIncomplete")
    file_stats: list[SessionGitFileStatDto] = Field(alias="fileStats")
    observed_at: StrictInt = Field(alias="observedAt", ge=0)

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["compareRef"] = self.compare_ref
        value["baseCommit"] = self.base_commit
        return value


class WorkspaceDirectoryEntryDto(ClosedModel):
    name: StrictStr
    relative_path: StrictStr = Field(alias="relativePath")
    kind: Literal["file", "directory"]
    size_bytes: StrictInt | None = Field(default=None, alias="sizeBytes", ge=0)


class WorkspaceListDirectoryResponseDto(MethodResultDto):
    path: StrictStr
    entries: list[WorkspaceDirectoryEntryDto]
    truncated: bool

    def to_json_value(self) -> dict[str, JsonValue]:
        return self.model_dump(mode="json", by_alias=True, exclude_none=True)


class WorkspaceFindFilesResponseDto(MethodResultDto):
    entries: list[WorkspaceDirectoryEntryDto]
    truncated: bool

    def to_json_value(self) -> dict[str, JsonValue]:
        return self.model_dump(mode="json", by_alias=True, exclude_none=True)


class WorkspaceReadFilePreviewResponseDto(MethodResultDto):
    path: StrictStr
    kind: Literal["text", "markdown", "code", "image", "pdf", "html", "unavailable"]
    size_bytes: StrictInt = Field(alias="sizeBytes", ge=0)
    truncated: bool
    content: StrictStr | None = None
    language: StrictStr | None = None
    reason: Literal["binary", "unsupported"] | None = None
    version: StrictStr | None = None
    mime_type: StrictStr | None = Field(default=None, alias="mimeType")

    def to_json_value(self) -> dict[str, JsonValue]:
        return self.model_dump(
            mode="json", by_alias=True, exclude_none=True
        )


class SessionGitMutationResponseDto(MethodResultDto):
    head: StrictStr
    branch: StrictStr | None = None
    status: SessionGitStatusResponseDto

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["branch"] = self.branch
        value["status"] = self.status.to_json_value()
        return value


class SessionGitStageResponseDto(SessionGitMutationResponseDto):
    pass


class SessionGitUnstageResponseDto(SessionGitMutationResponseDto):
    pass


class SessionGitDiscardResponseDto(SessionGitMutationResponseDto):
    pass


class SessionGitStageHunkResponseDto(SessionGitMutationResponseDto):
    pass


class SessionGitSuggestCommitMessageResponseDto(MethodResultDto):
    message: StrictStr
    source: Literal["heuristic", "model"]


class SessionGitCommitResponseDto(SessionGitMutationResponseDto):
    commit: StrictStr


class SessionGitSwitchBranchResponseDto(SessionGitMutationResponseDto):
    pass


class SessionGitCreateBranchResponseDto(SessionGitMutationResponseDto):
    pass


class GitRemoteDto(ClosedModel):
    name: StrictStr


class GitUpstreamDto(ClosedModel):
    remote: StrictStr
    branch: StrictStr


class SessionGitRemoteStatusResponseDto(MethodResultDto):
    branch: StrictStr | None = None
    remotes: list[GitRemoteDto]
    upstream: GitUpstreamDto | None = None
    ahead: StrictInt | None = Field(default=None, ge=0)
    behind: StrictInt | None = Field(default=None, ge=0)

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["branch"] = self.branch
        value["upstream"] = (
            self.upstream.to_json_value() if self.upstream is not None else None
        )
        value["ahead"] = self.ahead
        value["behind"] = self.behind
        return value


class SessionGitFetchResponseDto(SessionGitRemoteStatusResponseDto):
    remote: StrictStr
    head: StrictStr


class SessionGitPullResponseDto(SessionGitFetchResponseDto):
    status: SessionGitStatusResponseDto

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["status"] = self.status.to_json_value()
        return value


class SessionGitPushResponseDto(SessionGitPullResponseDto):
    pass


class SessionGitMergeResponseDto(SessionGitMutationResponseDto):
    operation_state: Literal["none", "merge", "rebase"] = Field(
        alias="operationState"
    )
    conflict_files: list[StrictStr] = Field(alias="conflictFiles")


class SessionGitMergeAbortResponseDto(SessionGitMergeResponseDto):
    pass


class SessionGitRebaseResponseDto(SessionGitMergeResponseDto):
    pass


class SessionGitRebaseContinueResponseDto(SessionGitRebaseResponseDto):
    pass


class SessionGitRebaseAbortResponseDto(SessionGitRebaseResponseDto):
    pass


class SessionRenameResponseDto(_SessionResponseDto):
    pass


class SessionDeleteResponseDto(MethodResultDto):
    deleted_session_id: StrictStr = Field(alias="deletedSessionId")


class SessionHandoffResponseDto(_SessionResponseDto):
    session_id: StrictStr = Field(alias="sessionId")
    worktree_id: StrictStr | None = Field(default=None, alias="worktreeId")

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["sessionId"] = self.session_id
        value["worktreeId"] = self.worktree_id
        return value


class SessionRestoreWorktreeResponseDto(_SessionResponseDto):
    session_id: StrictStr = Field(alias="sessionId")
    worktree_id: StrictStr = Field(alias="worktreeId")

    def to_json_value(self) -> dict[str, JsonValue]:
        value = super().to_json_value()
        value["sessionId"] = self.session_id
        value["worktreeId"] = self.worktree_id
        return value


class SettingsResponseDto(MethodResultDto, WorktreeSettingsDto):
    pass


class SettingsReadResponseDto(SettingsResponseDto):
    pass


class SettingsUpdateResponseDto(SettingsResponseDto):
    pass


class EventListResponseDto(MethodResultDto):
    items: list[EventEnvelopeDto]
    has_more: bool = Field(alias="hasMore")
    through_event_id: StrictInt = Field(alias="throughEventId")


class _RunResponseDto(MethodResultDto, RunDto):
    pass


class RunStartResponseDto(_RunResponseDto):
    pass


class RunCancelResponseDto(_RunResponseDto):
    pass


class ResumeVerificationDto(ClosedModel):
    run_id: StrictStr = Field(alias="runId")
    outcome: Literal[
        "safe_resume",
        "rebuild_context",
        "reindex_required",
        "approval_required",
        "reconciliation_required",
        "workspace_changed",
        "model_unavailable",
        "permission_changed",
        "cannot_resume",
    ]
    reasons: list[StrictStr]
    checked_at: StrictInt = Field(alias="checkedAt")


class LongTaskProgressDto(ClosedModel):
    run_id: StrictStr = Field(alias="runId")
    status: Literal[
        "running", "pause_requested", "paused", "resume_requested",
        "cancel_requested", "canceled", "completed", "failed", "interrupted",
    ]
    safe_point: Literal[
        "before_model", "after_model", "waiting_approval", "waiting_slot",
        "before_tool", "after_tool", "tool_executing", "after_checkpoint",
        "after_repository_generation",
    ] = Field(alias="safePoint")
    progress_sequence: StrictInt = Field(alias="progressSequence", ge=0)
    context_plan_id: StrictStr | None = Field(default=None, alias="contextPlanId")
    context_snapshot_id: StrictStr | None = Field(default=None, alias="contextSnapshotId")
    rule_snapshot_id: StrictStr | None = Field(default=None, alias="ruleSnapshotId")
    inventory_snapshot_id: StrictStr | None = Field(default=None, alias="inventorySnapshotId")
    index_snapshot_id: StrictStr | None = Field(default=None, alias="indexSnapshotId")
    permission_snapshot_hash: StrictStr | None = Field(default=None, alias="permissionSnapshotHash")
    workspace_path: StrictStr = Field(alias="workspacePath")
    workspace_device: StrictInt = Field(alias="workspaceDevice")
    workspace_inode: StrictInt = Field(alias="workspaceInode")
    workspace_owner: StrictInt = Field(alias="workspaceOwner")
    git_head: StrictStr | None = Field(default=None, alias="gitHead")
    side_effects_may_exist: bool = Field(alias="sideEffectsMayExist")
    reconciliation_required: bool = Field(alias="reconciliationRequired")
    pause_requested_at: StrictInt | None = Field(default=None, alias="pauseRequestedAt")
    cancel_requested_at: StrictInt | None = Field(default=None, alias="cancelRequestedAt")
    paused_at: StrictInt | None = Field(default=None, alias="pausedAt")
    resumed_at: StrictInt | None = Field(default=None, alias="resumedAt")
    updated_at: StrictInt = Field(alias="updatedAt")
    last_verification: ResumeVerificationDto | None = Field(
        default=None, alias="lastVerification"
    )


class _RunLifecycleResponseDto(MethodResultDto):
    run: RunDto
    task: LongTaskProgressDto | None = None
    resume_verification: ResumeVerificationDto | None = Field(
        default=None, alias="resumeVerification"
    )


class RunResumeResponseDto(_RunLifecycleResponseDto):
    pass


class ContextUsageResponseDto(MethodResultDto):
    context_usage: ContextUsageSnapshotDto | None = Field(
        default=None, alias="contextUsage"
    )


class ModelReasoningDto(ClosedModel):
    default_selection: ModelReasoningSelection = Field(alias="defaultSelection")
    selections: list[ModelReasoningSelection]


class ModelOptionDto(ClosedModel):
    api_key: StrictStr | None = Field(default=None, alias="apiKey", repr=False)
    id: StrictStr
    name: StrictStr
    vendor: StrictStr
    provider: StrictStr
    url: StrictStr | None = None
    supports_tool_call: bool = Field(alias="supportsToolCall")
    supports_images: bool = Field(alias="supportsImages")
    supports_reasoning: bool = Field(alias="supportsReasoning")
    reasoning: ModelReasoningDto | None = None
    custom: CustomModelSettings | None = None
    qoder: QoderModelSettings | None = None
    model_id: StrictStr | None = Field(default=None, alias="modelId")
    context_window_tokens: int | None = Field(default=None, alias="contextWindowTokens")
    max_output_tokens: int | None = Field(default=None, alias="maxOutputTokens")
    input_modalities: list[Literal["text", "image", "audio", "video"]] | None = Field(
        default=None, alias="inputModalities"
    )


class ModelListResponseDto(MethodResultDto):
    models: list[ModelOptionDto]
    default_model_id: StrictStr | None = Field(alias="defaultModelId")


class _ModelResponseDto(MethodResultDto, ModelOptionDto):
    pass


class ModelCreateResponseDto(_ModelResponseDto):
    pass


class ModelUpdateResponseDto(_ModelResponseDto):
    pass


class ModelDeleteResponseDto(MethodResultDto):
    deleted_model_id: StrictStr = Field(alias="deletedModelId")


class ModelReorderResponseDto(ModelListResponseDto):
    pass


class PresetModelDto(ClosedModel):
    id: StrictStr
    name: StrictStr
    url: StrictStr
    supports_tool_call: bool = Field(alias="supportsToolCall")
    supports_images: bool = Field(alias="supportsImages")
    supports_reasoning: bool = Field(alias="supportsReasoning")
    reasoning: ModelReasoningDto | None = None
    input_modalities: list[Literal["text", "image", "audio", "video"]] | None = Field(
        default=None, alias="inputModalities"
    )


class ProviderPresetDto(ClosedModel):
    id: Literal[
        "deepseek",
        "minimax",
        "kimi",
        "zhipu",
        "volcengine",
        "openai",
        "anthropic",
        "gemini",
    ]
    name: StrictStr
    models: list[PresetModelDto]


class ModelPresetsResponseDto(MethodResultDto):
    providers: list[ProviderPresetDto]


class PluginListResponseDto(MethodResultDto):
    plugins: list[PluginRecordDto]


class _PluginResponseDto(MethodResultDto, PluginRecordDto):
    pass


class PluginImportResponseDto(_PluginResponseDto):
    pass


class PluginSetEnabledResponseDto(_PluginResponseDto):
    pass


class PluginSetHookTrustResponseDto(_PluginResponseDto):
    pass


class PluginActivateResponseDto(_PluginResponseDto):
    pass


class PluginRemoveResponseDto(_PluginResponseDto):
    pass


class ManagedSkillDto(MethodResultDto, SkillMetadataDto):
    source_kind: Literal["user", "system", "plugin", "project"] = Field(alias="sourceKind")
    enabled: bool
    available: bool
    icon: StrictStr | None = None


class SkillDetailResponseDto(MethodResultDto):
    qualified_id: StrictStr = Field(alias="qualifiedId")
    content: StrictStr
    body: StrictStr
    directory: StrictStr


class SkillRemoveResponseDto(MethodResultDto):
    qualified_id: StrictStr = Field(alias="qualifiedId")
    removed: bool
    cleanup_pending: bool = Field(alias="cleanupPending")


class SkillListResponseDto(MethodResultDto):
    skills: list[ManagedSkillDto]


class McpListResponseDto(MethodResultDto):
    servers: list[McpServerRecordDto]


class McpSetEnabledResponseDto(MethodResultDto, McpServerRecordDto):
    pass


class McpCreateResponseDto(MethodResultDto, McpServerRecordDto):
    pass


class McpUpdateResponseDto(MethodResultDto, McpServerRecordDto):
    pass


class McpRemoveResponseDto(MethodResultDto):
    server_id: StrictStr = Field(alias="serverId")
    removed: bool


class ExtensionReadResponseDto(MethodResultDto):
    plugins: list[PluginRecordDto]
    skills: list[ManagedSkillDto]
    servers: list[McpServerRecordDto]
    through_event_id: StrictInt = Field(alias="throughEventId")


class ExtensionReadEventsResponseDto(EventListResponseDto):
    pass


class CheckpointListRequestDto(_CanonicalIdRequest):
    session_id: StrictStr = Field(alias="sessionId")
    _canonical_id_fields: ClassVar[tuple[str, ...]] = ("session_id",)


class CheckpointRewindRequestDto(MethodRequestDto):
    session_id: StrictStr = Field(alias="sessionId")
    checkpoint_id: StrictStr = Field(alias="checkpointId", min_length=1, max_length=128)
    operation_id: StrictStr | None = Field(default=None, alias="operationId", min_length=1, max_length=128)

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: str) -> str:
        try:
            if str(uuid.UUID(value)) != value:
                raise ValueError
        except ValueError as error:
            raise ValueError("session_id must be a canonical UUID") from error
        return value


class CheckpointDto(ClosedModel):
    id: StrictStr
    run_id: StrictStr = Field(alias="runId")
    item_ordinal: StrictInt = Field(alias="itemOrdinal", ge=0)
    creation_seq: StrictInt = Field(alias="creationSeq", ge=0)
    workspace_identity_hash: StrictStr = Field(alias="workspaceIdentityHash")
    git_head: StrictStr | None = Field(default=None, alias="gitHead")
    git_snapshot_id: StrictStr | None = Field(default=None, alias="gitSnapshotId")
    reconciliation_required: bool = Field(alias="reconciliationRequired")
    created_at: StrictInt = Field(alias="createdAt", ge=0)


class CheckpointListResponseDto(MethodResultDto):
    checkpoints: list[CheckpointDto]


class CheckpointRewindResponseDto(MethodResultDto):
    checkpoint_id: StrictStr = Field(alias="checkpointId")
    session_id: StrictStr = Field(alias="sessionId")
    run_id: StrictStr = Field(alias="runId")
    git_head: StrictStr = Field(alias="gitHead")
    restored_at: StrictInt = Field(alias="restoredAt", ge=0)
