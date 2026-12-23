from __future__ import annotations


from dataclasses import dataclass, field, replace
from contextlib import ExitStack
import errno
import hashlib
import json
import logging
from pathlib import Path
import platform
import sys
import threading
from typing import TYPE_CHECKING, Callable, cast

import anyio
from pydantic import ValidationError

if TYPE_CHECKING:
    from eidos_runtime.application.collaboration import CollaborationApplication

from eidos_runtime.db.storage import SessionStore
from eidos_runtime.extensions.skill_access import (
    SkillAccess,
)
from eidos_runtime.extensions.skills import SkillCreation
from eidos_runtime.infrastructure.remote_ssh import SSHCommandResult
from eidos_runtime.file_limits import MAX_PATCH_BYTES, MAX_SKILL_FILE_BYTES
from eidos_runtime.model.client import (
    CustomToolPayload,
    FunctionToolPayload,
    ModelResponse,
    ModelToolCall,
    ToolPayload,
)
from eidos_runtime.runtime.approval import (
    APPROVAL_REJECTION_GUIDANCE,
    ApprovalCoordinator,
    ApprovalOutcome,
)
from eidos_runtime.tools.remote_shell import RemoteShellAdapter, RemoteShellInput, RemoteShellResultData
from eidos_runtime.tools.web_search import WebSearchToolRuntime
from eidos_runtime.runtime.async_kernel import (
    AsyncKernelClosedError,
    RuntimeAsyncKernel,
    RuntimeAsyncTask,
)
from eidos_runtime.runtime.contracts import (
    RuntimeCancelled,
    SamplingOutcome,
    StepContext,
    ToolBatchOutcome,
)
from eidos_runtime.runtime.errors import (
    bounded_tool_result,
    safe_tool_result,
    tool_error,
    tool_result,
)
from eidos_runtime.runtime.events import RuntimeEvents
from eidos_runtime.runtime.background_tasks import (
    BACKGROUND_POLL_WAIT_MS,
    EXPLICIT_BACKGROUND_YIELD_MS,
    SLEEP_WAIT_GUIDANCE,
    background_origin,
    background_running_guidance,
    is_sleep_wait,
    mark_background,
    new_input_arrived,
)
from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
from eidos_runtime.runtime.resource_registry import ResourceRegistry
from eidos_runtime.runtime.runtime_dependencies import (
    RuntimeDependencyCatalogError,
    RuntimeDependencyCoordinator,
)
from eidos_runtime.tools.registry import ToolArgumentValidationResult
from eidos_runtime.models.runtime_dependencies import RuntimeDependencyBinding
from eidos_runtime.runtime.state_machine import RuntimePhaseTracker, RuntimeState
from eidos_runtime.runtime.tool_dispatcher import ToolDispatcher
from eidos_runtime.runtime.tool_execution import (
    HandlerOutcome,
    PreparedToolExecution,
    ToolExecutionController,
    ToolConcurrencyGate,
    ToolInfrastructureError,
    VerifiedToolExecutionResult,
)
from eidos_runtime.runtime.tool_fingerprints import tool_payload_fingerprint_value
from eidos_runtime.runtime.hooks import HookService
from eidos_runtime.runtime.permission_requests import (
    PermissionRequests, network_permission_result, unavailable_paths_summary,
    unavailable_permission_paths,
)
from eidos_runtime.runtime.permission_policy import PermissionPolicyEvaluator, PermissionDisposition
from eidos_runtime.sandbox.permissions import AdditionalPermissionProfile, NetworkPermissions, current_grants
from eidos_runtime.tools.request_permissions import RequestPermissionsInput
from eidos_runtime.workspace.codex_patch import PatchError, format_patch_error
from eidos_runtime.runtime.shell_orchestration import (
    GitWriteAccessError,
    ShellOrchestrationRequest,
    ShellOrchestrationRuntime,
    effective_shell_permissions,
    resolve_git_write_roots,
    verify_git_metadata_identities,
    collect_shell_review_scripts,
    references_core_protected_scope,
    ShellReviewScript,
)
from eidos_runtime.workspace.reader import capture_directory_identity
from eidos_runtime.runtime.tool_orchestrator import (
    OrchestratorApprovalRequest,
    OrchestratorContext,
    ToolOrchestrator,
)
from eidos_runtime.sandbox.denial import (
    SandboxDenied,
    SandboxDenialCategory,
    detect_sandbox_denial,
)
from eidos_runtime.sandbox.permissions import (
    BasePermissionProfile,
    EffectivePermissionProfile,
    FileSystemAccessMode,
    FileSystemPermissionEntry,
    materialize_effective_profile,
    merge_permissions,
    platform_shell_sandbox,
    SandboxAttempt,
    SandboxPermissions,
    SandboxType,
)
from eidos_runtime.sandbox.sensitive import (
    SensitiveScanError,
    SensitiveScanner,
)
from eidos_runtime.infrastructure import local_files
from eidos_runtime.sandbox.host_shell import HostShellUnavailableError
from eidos_runtime.sandbox.seatbelt import (
    SeatbeltUnavailableError,
    is_seatbelt_ready,
)
from eidos_runtime.sandbox.windows_mxc import MxcUnavailableError, current_mxc_helper
from eidos_runtime.persistence.shell_environment import ShellEnvironmentRepository
from eidos_runtime.sandbox.shell import (
    ShellProcessStartError,
    ShellWorkspaceChangedError,
    prepare_shell_launch_for_execution,
    process_start_failed_result,
    sandbox_unavailable_result,
    workspace_changed_result,
)
from eidos_runtime.sandbox.workspace_manifest import (
    WorkspaceDiff,
    attach_workspace_diff,
    diff_workspace_manifests,
)
from eidos_runtime.tools.workspace import (
    AppliedPatchDelta,
    PreparedPatch,
    ToolCancelled,
    WorkspacePathError,
    reject_protected_metadata_spelling,
    require_canonical_write_target,
)
from eidos_runtime.domain.browser import BrowserGrant, BrowserToolClass
from eidos_runtime.extensions.browser_plugin import BROWSER_PLUGIN_ID, bundled_browser_plugin_hash
from eidos_runtime.persistence.browser_grants import BrowserGrantRepository
from eidos_runtime.runtime.browser_tools import (
    BrowserCall,
    BrowserUploadRejected,
    browser_access_description,
    browser_call,
    browser_upload_description,
    chrome_missing,
    upload_paths,
    with_browser,
)
from eidos_runtime.tools.contracts import (
    GitWriteAccess,
    MAX_SHELL_DISPLAY_INTENT_LENGTH,
    NetworkAccess,
    RunShellInput,
    SHELL_TTY_WAIT_MS,
    WriteStdinInput,
    ControlShellInput,
    RuntimeDependencyBindingProvenance,
)
from eidos_runtime.tools.registry import (
    AdapterToolRuntime,
    EidosStateToolRuntime,
    ExternalToolRuntime,
    ShellToolRuntime,
    WorkspaceMutationRuntime,
)
from eidos_runtime.runtime.shell_process_manager import (
    ShellProcessManager,
    ShellProcessSessionNotFound,
    ShellSessionFinalizationError,
)
from eidos_runtime.i18n import t


def _host_platform_label() -> str:
    if sys.platform == "win32":
        return "Windows"
    if sys.platform == "darwin":
        return "macOS"
    return platform.system() or "host OS"


logger = logging.getLogger("eidos.runtime")

_WORKSPACE_READ_TOOLS = frozenset({
    "list_files",
    "read_file",
    "read_file_range",
    "search_text",
})
_PRESENTATION_ONLY_TOOL_INPUTS = frozenset({
    *_WORKSPACE_READ_TOOLS,
    "run_shell",
    "write_stdin",
    "control_shell",
    "read_tool_output",
    "apply_patch",
})


def _tool_payload_value(call: ModelToolCall) -> dict[str, object] | str:
    if isinstance(call.payload, FunctionToolPayload):
        return call.payload.arguments
    if isinstance(call.payload, CustomToolPayload):
        return call.payload.input
    raise ValueError("unsupported_tool_payload")


def _scan_tool_payload(
    scanner: SensitiveScanner, call: ModelToolCall
) -> ToolPayload:
    if call.name in _PRESENTATION_ONLY_TOOL_INPUTS:
        return call.payload
    if isinstance(call.payload, FunctionToolPayload):
        scanned = scanner.scan_json(
            call.payload.arguments,
            max_bytes=MAX_SKILL_FILE_BYTES if call.name == "skill_create" else 512 * 1024,
        )
        if not isinstance(scanned, dict) or scanned != call.payload.arguments:
            raise SensitiveScanError("sensitive tool arguments")
        return FunctionToolPayload(arguments=scanned)
    if isinstance(call.payload, CustomToolPayload):
        scanned = scanner.scan_text(call.payload.input, max_bytes=MAX_PATCH_BYTES)
        if scanned.text != call.payload.input:
            raise SensitiveScanError("sensitive tool input")
        return CustomToolPayload(input=call.payload.input)
    raise SensitiveScanError("unsupported tool payload")


def _fit_shell_display_intent(text: str) -> str:
    if len(text) <= MAX_SHELL_DISPLAY_INTENT_LENGTH:
        return text
    return text[: MAX_SHELL_DISPLAY_INTENT_LENGTH - 1].rstrip() + "…"


def _serialize_tool_payload(payload: ToolPayload) -> str:
    if isinstance(payload, FunctionToolPayload):
        value: object = payload.arguments
    elif isinstance(payload, CustomToolPayload):
        value = {"kind": "custom", "input": payload.input}
    else:
        raise ValueError("unsupported_tool_payload")
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )


@dataclass(frozen=True)
class _HandlerDependencies:
    store: SessionStore
    dispatcher: ToolDispatcher
    events: RuntimeEvents
    sensitive: SensitiveScanner
    shell_available: bool
    execute_side_effect: Callable[
        ...,
        tuple[ApprovalOutcome, VerifiedToolExecutionResult | None],
    ]
    authorize_side_effect: Callable[..., ApprovalOutcome]
    execute_workspace_side_effect: Callable[..., VerifiedToolExecutionResult]
    authorize_workspace_side_effect: Callable[..., None]
    run_exclusive_side_effect: Callable[..., object]
    mark_execution_started: Callable[[], None] = lambda: None
    execution_started: Callable[[], bool] = lambda: False
    observe_execution_result: Callable[[dict[str, object]], None] = lambda _result: None
    resources: ResourceRegistry = field(default_factory=ResourceRegistry)
    shell_process_manager: ShellProcessManager | None = None
    base_permissions: BasePermissionProfile | None = None
    skill_access: SkillAccess | None = None
    runtime_dependencies: RuntimeDependencyCoordinator | None = None
    permissions: PermissionRequests | None = None
    hooks: HookService | None = None


class _BoundShellOrchestrationRuntime(ShellOrchestrationRuntime):
    """Keep a dependency-bound Shell inside the verified sandbox."""

    def escalation_allowed(
        self,
        _request: ShellOrchestrationRequest,
        _context: OrchestratorContext,
    ) -> bool:
        return False


def _dependency_binding_error_result(
    tool_name: str,
    code: str,
    summary: str,
) -> dict[str, object]:
    return tool_result(
        tool_name,
        "error",
        code,
        summary,
        {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "truncated": False,
            "termination": "not_started",
            "workspaceChanged": False,
        },
    )


def _attach_dependency_provenance(
    result: dict[str, object],
    provenance: RuntimeDependencyBindingProvenance,
) -> dict[str, object]:
    attached = dict(result)
    data = dict(
        attached.get("data") if isinstance(attached.get("data"), dict) else {}
    )
    data["dependencyBinding"] = provenance.model_dump(
        mode="json",
        by_alias=True,
        exclude_none=True,
    )
    attached["data"] = data
    return attached


class ReadOnlyToolHandler:
    def __init__(self, dependencies: _HandlerDependencies) -> None:
        self.dependencies = dependencies

    def execute(
        self,
        _run_id: str,
        _item: dict[str, object],
        call: ModelToolCall,
        cancel: threading.Event,
        runtime: AdapterToolRuntime,
    ) -> HandlerOutcome:
        prepared = runtime.prepare(self, call.arguments, cancel)
        raw = runtime.execute(self, prepared, cancel)
        verified = runtime.verify(self, prepared, raw, cancel)
        return HandlerOutcome(
            verified.result,
            "completed",
            activations=verified.activated_tool_names,
            model_content=verified.model_content,
        )


class FileChangeToolHandler:
    def __init__(self, dependencies: _HandlerDependencies) -> None:
        self.dependencies = dependencies

    def execute(
        self, run_id: str, item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event, runtime: WorkspaceMutationRuntime,
    ) -> HandlerOutcome:
        executor = runtime.implementation.executor  # type: ignore[attr-defined]
        try:
            base = self.dependencies.base_permissions
            if base is None:
                base = BasePermissionProfile.for_workspace(workspace_root=executor.workspace.path)
            if self.dependencies.skill_access is not None:
                base = base.model_copy(update={"active_skill_roots": tuple(
                    str(path) for path in self.dependencies.skill_access.active_roots()
                )})
            paths = executor.external_patch_paths(
                _tool_payload_value(call),
                approval_roots=(*base.approval_write_roots, *base.active_skill_roots,
                                *base.protected_write_paths),
            ) if call.name == "apply_patch" else ()
            if call.name != "apply_patch":
                reject_protected_metadata_spelling(Path(call.arguments["path"]).parts)
                target = executor.workspace.path / call.arguments["path"]
                if not any(target.is_relative_to(Path(root)) for root in base.workspace_roots) or any(
                    target == Path(root) or target.is_relative_to(root)
                    for root in (*base.protected_write_paths, *base.approval_write_roots)
                ) or any(name in target.parts for name in (".git", ".agents", ".eidos")):
                    paths = (target,)
            if paths and self.dependencies.base_permissions is None:
                return HandlerOutcome(tool_error(call.name, "permission_not_requestable", "File permissions are unavailable"), "failed", "failed")
            entries = []
            for path in paths:
                # Authorization and the commit helper must name the same location.
                require_canonical_write_target(path)
                permission_path = path
                while not permission_path.exists():
                    permission_path = permission_path.parent
                entries.append(FileSystemPermissionEntry(
                    path=str(permission_path), access=FileSystemAccessMode.WRITE,
                    recursive=permission_path != path,
                ))
            additional = AdditionalPermissionProfile(fileSystem=tuple(
                {entry.path: entry for entry in entries}.values()
            ))
            granted = current_grants(self.dependencies.store.run_permission_grants(run_id))
            decision = PermissionPolicyEvaluator().evaluate(base, granted, additional)
            if decision.disposition is PermissionDisposition.DENY:
                return HandlerOutcome(tool_error(call.name, decision.reason_code, "This path cannot be authorized for writing"), "failed", "failed")
            effective = materialize_effective_profile(base, merge_permissions(granted, additional), allow_protected=True)

            def revalidate_permissions() -> EffectivePermissionProfile:
                return materialize_effective_profile(base, merge_permissions(
                    current_grants(self.dependencies.store.run_permission_grants(run_id)), additional,
                ), allow_protected=True)

            scope = ExitStack()
            scope.enter_context(executor.external_write_scope(paths, effective, revalidate_permissions))
            executor.external_write_approved = decision.disposition is PermissionDisposition.ALLOW
            executor.dangerous_write = decision.requires_human_confirmation
        except PatchError as error:
            return HandlerOutcome(tool_error(
                call.name, error.code, format_patch_error(error),
            ), "failed", "failed")
        except (WorkspacePathError, ValidationError, OSError, ValueError) as error:
            return HandlerOutcome(tool_error(
                call.name, getattr(error, "code", "file_prepare_failed"),
                "File paths or permissions could not be prepared",
            ), "failed", "failed")
        with scope:
            return self._execute(run_id, item, call, cancel, runtime)

    def _execute_file_effect(
        self, run_id: str, item: dict[str, object], prepared: PreparedToolExecution,
        cancel: threading.Event, runtime: WorkspaceMutationRuntime,
        execute: Callable[[], dict[str, object]],
    ) -> VerifiedToolExecutionResult:
        executor = runtime.implementation.executor  # type: ignore[attr-defined]

        external = bool(executor._external_writers)
        permissions = executor.write_permissions
        full_access = bool(permissions and permissions.full_access)
        unsandboxed = full_access or (not local_files.WINDOWS and not is_seatbelt_ready())
        if unsandboxed and permissions is None:
            return VerifiedToolExecutionResult(result=tool_error(
                runtime.spec.name, "sandbox_unavailable", "File sandbox is unavailable and escalation is forbidden",
            ))
        if full_access or ((not external or executor.external_write_approved) and not unsandboxed):
            # AGENTS.md: every write without Seatbelt needs its own approval.
            executor.unsandboxed_write = full_access
            if external:
                prepared = prepared.model_copy(update={"intent_preconditions": {
                    **prepared.intent_preconditions,
                    **({"authorization": "run_grant"} if not full_access else {}),
                    "mutationScope": "external_file",
                    "effectivePermissions": permissions.summary() if permissions is not None else {},
                }})
            return self.dependencies.execute_workspace_side_effect(
                item=item, prepared=prepared, cancel=cancel, execute=execute,
            )
        request = {
            "kind": "file_change",
            "sandboxPermissions": "require_escalated" if unsandboxed else "with_additional_permissions",
            "effectivePermissions": permissions.summary() if permissions is not None else {},
            "profileHash": permissions.profile_hash if permissions is not None else None,
            "additionalPermissions": AdditionalPermissionProfile(fileSystem=tuple(
                FileSystemPermissionEntry(
                    path=entry.resolved_path, access=entry.access, recursive=entry.recursive,
                ) for entry in permissions.entries if entry.source == "additional"
            )).model_dump(mode="json", by_alias=True, exclude_none=True) if permissions is not None else None,
            "paths": prepared.approval_description.get("paths", []),
            "workspaceIdentity": {
                "path": str(executor.workspace.path), "device": executor.workspace.device,
                "inode": executor.workspace.inode, "owner": executor.workspace.owner,
            },
        }
        if executor.dangerous_write:
            request["requiresHumanConfirmation"] = True
        if executor.dangerous_write or unsandboxed:
            request["riskWarning"] = t("此操作会修改受保护路径或在沙盒外写入。它可能改变 Eidos 数据、Runtime、系统 Skill 或 Git metadata。批准仅适用于本次文件变更。")
        # In request-approval mode the approved path scope covers later writes
        # in this task. Protected and unsandboxed writes stay one-off.
        # Only existing files qualify: a new file's scope is its nearest
        # existing ancestor, and a task grant also reaches later Shell commands.
        task_grant = (
            external and permissions is not None and not executor.dangerous_write and not unsandboxed
            and all(Path(path).is_file() for path in executor._external_writers)
            # Run snapshots omit approvalMode when it is the default manual mode.
            and self.dependencies.store.read_run(run_id).get("approvalMode", "manual") == "manual"
        )
        if task_grant:
            request["grantScope"] = "run"
        approved_prepared = prepared.model_copy(update={
            "approval_description": {
                **prepared.approval_description,
                "summary": ("Write files without the sandbox" if unsandboxed else "Write files in the requested permission scope"),
                **request,
            },
            "approval_request": {**request, **(
                {"permissions": request["additionalPermissions"]} if task_grant else {}
            )},
            "approval_kind": "escalated" if unsandboxed else "additional_permissions",
            "transition_reason": "file_write_permission_requested",
            "intent_preconditions": {
                **prepared.intent_preconditions, "authorization": "approval",
                "mutationScope": "external_file" if external else "workspace", **request,
            },
        })

        def authorized_write() -> dict[str, object]:
            try:
                executor.verify_write_scope()
            except (WorkspacePathError, OSError, ValueError):
                return tool_error(runtime.spec.name, "workspace_identity_changed", "Approved file paths changed before execution")
            executor.external_write_approved = True
            executor.unsandboxed_write = unsandboxed
            return execute()

        approval, verified = self.dependencies.execute_side_effect(
            run_id=run_id, item=item, prepared=approved_prepared,
            cancel=cancel, execute=authorized_write,
        )
        if verified is not None:
            return verified
        return VerifiedToolExecutionResult(result=tool_error(
            runtime.spec.name, "user_rejected" if approval.decision != "approve" else "file_write_failed",
            (getattr(approval, "feedback", None) or APPROVAL_REJECTION_GUIDANCE)
            if approval.decision != "approve" else APPROVAL_REJECTION_GUIDANCE,
        ))

    def _execute(
        self,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        cancel: threading.Event,
        runtime: WorkspaceMutationRuntime,
    ) -> HandlerOutcome:
        prepared = runtime.implementation.prepare_file_change(
            _tool_payload_value(call), cancel  # type: ignore[attr-defined]
        )
        if isinstance(prepared, dict):
            return HandlerOutcome(
                bounded_tool_result(call.name, prepared), "failed", "failed"
            )
        if isinstance(prepared, PreparedPatch):
            if prepared.changes and all(
                change.kind == "update"
                and change.base_sha256 is not None
                and not change.diff
                for change in prepared.changes
            ):
                return HandlerOutcome(
                    tool_result(
                        call.name,
                        "success",
                        "no_changes",
                        "Patch did not change any files",
                        {"path": prepared.path, "changes": []},
                    ),
                    "completed",
                    execution_skipped=True,
                )
            paths = list(dict.fromkeys(
                path for change in prepared.changes
                for path in (change.path, change.new_path) if path is not None
            ))
            committed_delta = AppliedPatchDelta()
            prepared_execution = PreparedToolExecution(
                approval_description={
                    "kind": "file_change",
                    "summary": f"Modify {len(paths)} files",
                    "paths": paths,
                    "diff": prepared.diff,
                },
                approval_diff=prepared.diff,
                base_sha256=prepared.base_sha256,
                transition_reason="workspace_file_authorized",
                intent_preconditions={
                    "authorization": "workspace",
                    "paths": paths,
                    "baseShas": [
                        change.base_sha256 for change in prepared.changes
                    ],
                },
            )
            change = self.dependencies.store.record_workspace_change(
                str(item["id"]),
                diff=prepared.diff,
                base_sha256=prepared.base_sha256,
            )

            self.dependencies.events.publish(change, item=change.value)

            def execute_patch() -> dict[str, object]:
                nonlocal committed_delta
                result, committed_delta = runtime.implementation.commit_patch(  # type: ignore[attr-defined]
                    prepared, cancel
                )
                return result

            verified = self._execute_file_effect(
                run_id=run_id, runtime=runtime,
                item=item,
                prepared=prepared_execution,
                cancel=cancel,
                execute=execute_patch,
            )
            result = verified.result
            if result["outcome"] == "success":
                self.dependencies.store.clear_rejects(run_id)
            changed = bool(committed_delta.changes) or result.get("sideEffectsMayExist") is True
            status = "completed" if result["outcome"] == "success" else "failed"
            return HandlerOutcome(
                result,
                status,
                status,
                workspace_changed=changed,
                diff_hash=(
                    hashlib.sha256(prepared.diff.encode("utf-8")).hexdigest()
                    if changed else None
                ),
            )
        if prepared.base_sha256 is not None and not prepared.diff:
            return HandlerOutcome(
                tool_result(
                    call.name,
                    "success",
                    "no_changes",
                    "File already matches the requested content",
                    {"path": prepared.path, "baseSha256": prepared.base_sha256},
                ),
                "completed",
                execution_skipped=True,
            )
        prepared_execution = PreparedToolExecution(
            approval_description={
                "kind": "file_change",
                "summary": f"Modify {prepared.path}",
                "paths": [prepared.path],
                "diff": prepared.diff,
            },
            approval_diff=prepared.diff,
            base_sha256=prepared.base_sha256,
            transition_reason="workspace_file_authorized",
            intent_preconditions={
                "authorization": "workspace",
                "path": prepared.path,
                "baseSha256": prepared.base_sha256,
            },
        )
        change = self.dependencies.store.record_workspace_change(
            str(item["id"]),
            diff=prepared.diff,
            base_sha256=prepared.base_sha256,
        )
        self.dependencies.events.publish(change, item=change.value)
        verified = self._execute_file_effect(
            run_id=run_id, runtime=runtime,
            item=item,
            prepared=prepared_execution,
            cancel=cancel,
            execute=lambda: runtime.implementation.commit_file_change(  # type: ignore[attr-defined]
                prepared, cancel
            ),
        )
        result = verified.result
        if result["outcome"] == "success" and result.get("code") != "no_changes":
            self.dependencies.store.clear_rejects(run_id)
        status = "completed" if result["outcome"] == "success" else "failed"
        changed = (result["outcome"] == "success" and result.get("code") != "no_changes") or result.get("sideEffectsMayExist") is True
        return HandlerOutcome(
            result,
            status,
            status,
            workspace_changed=changed,
            diff_hash=(
                hashlib.sha256(prepared.diff.encode("utf-8")).hexdigest()
                if changed else None
            ),
        )


class ShellToolHandler:
    def __init__(self, dependencies: _HandlerDependencies) -> None:
        self.dependencies = dependencies

    def _write_stdin(
        self, run_id: str, item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        arguments = WriteStdinInput.model_validate(call.arguments)
        manager = self.dependencies.shell_process_manager
        if manager is None:
            raise RuntimeError("shell process manager is unavailable")
        # The existing process retains its permission, not an execution permit.
        # Empty reads create no new side effect; input gets its own intent.
        try:
            manager.require_session(arguments.sessionId)
        except ShellProcessSessionNotFound:
            return HandlerOutcome(tool_error(call.name, "shell_session_not_found", "Shell session is unavailable in this Run"), "failed", "failed")
        if arguments.chars:
            self.dependencies.authorize_workspace_side_effect(
                item=item,
                prepared=PreparedToolExecution(
                    approval_description={"kind": "command_input", "summary": "Send input to the existing command"},
                    transition_reason="shell_session_input",
                    intent_preconditions={"sessionId": arguments.sessionId, "operation": "interrupt" if arguments.chars == "\x03" else "write"},
                ),
            )
        # Polling a background command waits here until it ends or new input
        # arrives, so a model that polls costs one call instead of a turn
        # every few seconds.
        # A command whose started process already exited has delivered its
        # result; its leftover processes may run indefinitely.
        background_poll = (not arguments.chars and manager.is_background(arguments.sessionId)
                           and not manager.leader_exit(arguments.sessionId)[0])
        try:
            result = manager.write_stdin(arguments.sessionId, arguments.chars,
                yield_time_ms=BACKGROUND_POLL_WAIT_MS if background_poll else arguments.yieldTimeMs,
                cancel=cancel, on_input=self.dependencies.mark_execution_started,
                should_release=new_input_arrived(BackgroundTaskRepository(self.dependencies.store.database), run_id)
                if background_poll else None)
            self.dependencies.observe_execution_result(result)
            data = result.get("data")
            if background_poll and isinstance(data, dict) and data.get("executionStatus") == "running" \
                    and data.get("backgroundProcesses") is not True:
                result = {**result, "summary": background_running_guidance(arguments.sessionId)}
        except ShellSessionFinalizationError:
            result = tool_result(call.name, "error", "shell_result_commit_failed", "Command exit could not be persisted", side_effects_may_exist=True, reconciliation_required=True)
        except RuntimeError as error:
            started = self.dependencies.execution_started()
            result = tool_result(call.name, "error", "shell_stdin_failed", "Shell input or observation failed", side_effects_may_exist=started, reconciliation_required=started)
            logger.warning("Shell session operation failed: %s", type(error).__name__)
        result = safe_tool_result(
            self.dependencies.sensitive,
            call.name,
            bounded_tool_result(call.name, result),
            scan_output=False,
        )
        return HandlerOutcome(result, "completed" if result.get("outcome") == "success" else "failed", "completed")

    def _control_shell(
        self, run_id: str, item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        arguments = ControlShellInput.model_validate(call.arguments)
        manager = self.dependencies.shell_process_manager
        if manager is None:
            raise RuntimeError("shell process manager is unavailable")
        try:
            manager.require_session(arguments.sessionId)
        except ShellProcessSessionNotFound:
            return HandlerOutcome(tool_error(call.name, "shell_session_not_found", "Shell session is unavailable in this Run"), "failed", "failed")
        if arguments.action != "background":
            # Moving a command to the background changes no process.
            self.dependencies.authorize_workspace_side_effect(
                item=item,
                prepared=PreparedToolExecution(
                    approval_description={"kind": "command_input", "summary": f"Control the existing command: {arguments.action}"},
                    transition_reason="shell_session_control",
                    intent_preconditions={"sessionId": arguments.sessionId, "operation": arguments.action},
                ),
            )
        try:
            result = manager.control(
                arguments.sessionId, arguments.action, columns=arguments.columns,
                rows=arguments.rows, yield_time_ms=arguments.yieldTimeMs, cancel=cancel,
                on_input=self.dependencies.mark_execution_started,
            )
            self.dependencies.observe_execution_result(result)
        except ShellSessionFinalizationError:
            result = tool_result(call.name, "error", "shell_result_commit_failed", "Command exit could not be persisted", side_effects_may_exist=True, reconciliation_required=True)
        except (RuntimeError, OSError) as error:
            started = self.dependencies.execution_started()
            result = tool_result(call.name, "error", "shell_control_failed", "Shell control failed; use resize only for a live PTY and close_stdin only for PIPE", side_effects_may_exist=started, reconciliation_required=started)
            logger.warning("Shell control failed: %s", type(error).__name__)
        if arguments.action == "background" and result.get("code") == "shell_control_failed":
            result = {**result, "summary": "The command already ended; its result is in the session output"}
        if arguments.action == "background" and result.get("data", {}).get("executionStatus") == "running":
            result = mark_background(result, "promoted")
            manager.mark_background(arguments.sessionId)
        result = safe_tool_result(self.dependencies.sensitive, call.name,
                                  bounded_tool_result(call.name, result), scan_output=False)
        return HandlerOutcome(result, "completed" if result.get("outcome") == "success" else "failed", "completed")

    def execute(
        self,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        cancel: threading.Event,
        runtime: ShellToolRuntime,
    ) -> HandlerOutcome:
        if call.name == "write_stdin":
            return self._write_stdin(run_id, item, call, cancel)
        if call.name == "control_shell":
            return self._control_shell(run_id, item, call, cancel)
        shell_input = RunShellInput.model_validate_json(
            json.dumps(call.arguments, ensure_ascii=False)
        )
        full_access = bool(self.dependencies.base_permissions and self.dependencies.base_permissions.full_access)
        effective_sandbox_permissions = shell_input.effective_sandbox_permissions
        default_sandbox = platform_shell_sandbox()
        if (
            effective_sandbox_permissions
            is not SandboxPermissions.REQUIRE_ESCALATED
            and not full_access
            and not self.dependencies.shell_available
        ):
            return HandlerOutcome(
                tool_error(
                    call.name, "sandbox_unavailable", "Shell sandbox is unavailable"
                ),
                "failed",
                "failed",
            )
        if (
            default_sandbox is SandboxType.WINDOWS_MXC
            and not full_access
            and effective_sandbox_permissions is not SandboxPermissions.REQUIRE_ESCALATED
            and shell_input.tty
        ):
            return HandlerOutcome(
                tool_error(call.name, "sandbox_unavailable", "Windows MXC supports PIPE; omit tty to run this command."),
                "failed",
                "failed",
            )
        command = shell_input.command
        cwd_value = shell_input.cwd
        # The command runs in the foreground like a terminal for up to two
        # minutes. A terminal session usually waits for input, so it returns
        # sooner; an explicit background command waits only long enough to
        # catch an immediate failure.
        yield_time_ms = (
            min(shell_input.yieldTimeMs, EXPLICIT_BACKGROUND_YIELD_MS)
            if shell_input.runInBackground
            else shell_input.yieldTimeMs
            if "yieldTimeMs" in shell_input.model_fields_set or not shell_input.tty
            else SHELL_TTY_WAIT_MS
        )
        if is_sleep_wait(command) and self.dependencies.shell_process_manager is not None \
                and self.dependencies.shell_process_manager.has_background_running():
            return HandlerOutcome(tool_error(call.name, "sleep_wait_rejected", SLEEP_WAIT_GUIDANCE), "failed", "failed")
        display_command = self.dependencies.sensitive.redact_for_presentation(
            command
        ).text
        display_cwd = self.dependencies.sensitive.redact_for_presentation(
            cwd_value
        ).text
        display_justification = (
            self.dependencies.sensitive.redact_for_presentation(
                shell_input.justification
            ).text
            if shell_input.justification is not None
            else None
        )
        # This watchdog bounds one observation, not the managed process lifetime.
        timeout = runtime.spec.timeout_seconds
        try:
            cwd = runtime.implementation.prepare_shell(  # type: ignore[attr-defined]
                cwd_value, cancel
            )
        except ToolCancelled:
            raise RuntimeCancelled from None
        except WorkspacePathError as error:
            return HandlerOutcome(
                tool_error(call.name, error.code, "Shell workspace is unsafe"),
                "failed",
                "failed",
            )
        workspace = runtime.implementation.executor.workspace  # type: ignore[attr-defined]
        git_write_roots: tuple[str, ...] = ()
        try:
            verify_git_metadata_identities(workspace)
        except GitWriteAccessError as error:
            return HandlerOutcome(
                tool_error(
                    call.name,
                    str(error),
                    "Shell Git metadata no longer matches the saved workspace",
                ),
                "failed",
                "failed",
            )
        if shell_input.gitWriteAccess is GitWriteAccess.REQUEST and not full_access:
            try:
                git_write_roots = resolve_git_write_roots(cwd)
            except GitWriteAccessError as error:
                return HandlerOutcome(
                    tool_error(
                        call.name,
                        str(error),
                        "Git write access requires the current verified repository",
                    ),
                    "failed",
                    "failed",
                )
        try:
            effective_additional_permissions = effective_shell_permissions(
                shell_input,
                git_write_roots,
            )
        except (OSError, RuntimeError, ValueError):
            if not full_access:
                unavailable = unavailable_permission_paths(shell_input.additionalPermissions)
                return HandlerOutcome(
                    tool_error(
                        call.name,
                        "permission_not_requestable",
                        unavailable_paths_summary(unavailable) if unavailable
                        else "Requested permission paths must exist and resolve to one location",
                    ),
                    "failed",
                    "failed",
                )
            # Full access ignores redundant permission requests.
            effective_additional_permissions = None
        skill_access = self.dependencies.skill_access
        skill_invocation = (
            skill_access.activate_implicit(command, cwd.path)
            if skill_access is not None
            else None
        )
        active_skill_roots = (
            skill_access.active_roots() if skill_access is not None else ()
        )
        dependency_binding: RuntimeDependencyBinding | None = None
        dependency_skill_id: str | None = None
        dependency_environment = None
        dependency_provenance: RuntimeDependencyBindingProvenance | None = None
        dependency_binding_id = shell_input.dependencyBindingId
        dependency_profile = None
        if skill_invocation is not None and skill_invocation.script_path is not None:
            coordinator = self.dependencies.runtime_dependencies
            if coordinator is not None:
                try:
                    dependency_profile = coordinator.prepare_skill_resources(
                        skill_invocation.qualified_id, command, cwd.path,
                        skill_invocation.script_path, cancel,
                    )
                except RuntimeDependencyCatalogError as error:
                    if cancel.is_set():
                        raise RuntimeCancelled from None
                    return HandlerOutcome(
                        _dependency_binding_error_result(call.name, error.code,
                            "Document components could not be prepared. Retry this operation or check resource status."),
                        "failed", "failed",
                    )
        if dependency_binding_id is None and skill_invocation is not None:
            coordinator = self.dependencies.runtime_dependencies
            if coordinator is None:
                return HandlerOutcome(
                    _dependency_binding_error_result(
                        call.name, "catalog_unavailable",
                        "Runtime dependency bindings are unavailable",
                    ), "failed", "failed",
                )
            try:
                selected = coordinator.binding_for_skill(skill_invocation.qualified_id, profile=dependency_profile)
                if selected is not None:
                    dependency_binding_id = selected.binding_id
            except RuntimeDependencyCatalogError as error:
                return HandlerOutcome(
                    _dependency_binding_error_result(
                        call.name, error.code, "Runtime dependency binding is invalid",
                    ), "failed", "failed",
                )
        if dependency_binding_id is not None:
            coordinator = self.dependencies.runtime_dependencies
            if coordinator is None:
                return HandlerOutcome(
                    _dependency_binding_error_result(
                        call.name,
                        "catalog_unavailable",
                        "Runtime dependency bindings are unavailable",
                    ),
                    "failed",
                    "failed",
                )
            try:
                dependency_binding, dependency_skill_id = (
                    coordinator.resolve_shell_binding(
                        dependency_binding_id,
                        active_skill_ids=(
                            tuple(
                                record.qualified_id
                                for record in skill_access.records()
                            )
                            if skill_access is not None
                            else ()
                        ),
                        implicit_skill_id=(
                            skill_invocation.qualified_id
                            if skill_invocation is not None
                            else None
                        ),
                        implicit_profile=dependency_profile,
                    )
                )
                dependency_environment = coordinator.shell_environment(
                    dependency_binding, resource_profile=dependency_profile,
                )
                dependency_provenance = coordinator.binding_provenance(
                    dependency_binding,
                    qualified_skill_id=dependency_skill_id,
                )
            except RuntimeDependencyCatalogError as error:
                return HandlerOutcome(
                    _dependency_binding_error_result(
                        call.name,
                        error.code,
                        "Runtime dependency binding is invalid",
                    ),
                    "failed",
                    "failed",
                )
        base_permissions = self.dependencies.base_permissions
        if base_permissions is None:
            raise RuntimeError("step permission profile is unavailable")
        grants = current_grants(self.dependencies.store.run_permission_grants(run_id))
        if active_skill_roots:
            base_permissions = base_permissions.model_copy(update={
                "active_skill_roots": tuple(
                    str(root) for root in active_skill_roots
                ),
            })
        if dependency_binding is not None:
            coordinator = self.dependencies.runtime_dependencies
            assert coordinator is not None
            try:
                base_permissions = coordinator.permission_profile(
                    base_permissions,
                    dependency_binding,
                )
            except RuntimeDependencyCatalogError as error:
                return HandlerOutcome(
                    _dependency_binding_error_result(
                        call.name,
                        error.code,
                        "Runtime dependency binding is invalid",
                    ),
                    "failed",
                    "failed",
                )
        if git_write_roots:
            base_permissions = base_permissions.model_copy(update={
                "approval_write_roots": tuple(dict.fromkeys((
                    *base_permissions.approval_write_roots,
                    *git_write_roots,
                ))),
                "protected_write_paths": tuple(dict.fromkeys((
                    *base_permissions.protected_write_paths,
                    *git_write_roots,
                ))),
            })
        if (
            effective_sandbox_permissions
            is not SandboxPermissions.REQUIRE_ESCALATED
            and not full_access
            and not (current_mxc_helper() is not None if local_files.WINDOWS else is_seatbelt_ready())
        ):
            return HandlerOutcome(
                sandbox_unavailable_result(skill_invocation=skill_invocation),
                "failed",
                "failed",
            )
        workspace_diff = None
        delta_sequence = 0

        def stream_safe_output(text: str) -> None:
            nonlocal delta_sequence
            text = self.dependencies.sensitive.redact_for_presentation(text).text
            delta_sequence += 1
            mutation = self.dependencies.store.append_item_deltas_committed(
                str(item["id"]), (text,), delta_sequence
            )
            self.dependencies.events.publish(mutation, item=mutation.value)

        manifest_before = (
            runtime.implementation.executor.workspace_manifest()  # type: ignore[attr-defined]
        )
        manifest_after = manifest_before

        def observe_workspace(
            result: dict[str, object], observation_cancel: threading.Event,
        ) -> WorkspaceDiff:
            nonlocal manifest_after
            try:
                manifest_after = runtime.implementation.executor.refresh_workspace_index(observation_cancel)  # type: ignore[attr-defined]
            except WorkspacePathError as error:
                # A failed scan may leave a cached complete manifest. It is not
                # evidence that the command left the workspace unchanged.
                manifest_after = replace(
                    runtime.implementation.executor.workspace_manifest(),  # type: ignore[attr-defined]
                    complete=False,
                )
                if error.code in {
                    "workspace_identity_changed", "workspace_identity_unavailable",
                    "workspace_unavailable", "workspace_boundary_violation",
                }:
                    result["reconciliationRequired"] = True
                logger.warning("shell_workspace_observation_incomplete", extra={
                    "run_id": run_id, "tool_call_id": item["toolCall"]["id"],
                    "reason_code": error.code,
                })
            if git_write_roots:
                try:
                    if resolve_git_write_roots(cwd) != git_write_roots:
                        raise GitWriteAccessError(
                            "git_repository_identity_changed"
                        )
                except GitWriteAccessError as error:
                    manifest_after = replace(manifest_after, complete=False)
                    result["reconciliationRequired"] = True
                    logger.warning("shell_git_metadata_observation_incomplete", extra={
                        "run_id": run_id,
                        "tool_call_id": item["toolCall"]["id"],
                        "reason_code": str(error),
                    })
            else:
                try:
                    verify_git_metadata_identities(workspace)
                except GitWriteAccessError as error:
                    manifest_after = replace(manifest_after, complete=False)
                    result["reconciliationRequired"] = True
                    logger.warning("shell_git_metadata_observation_incomplete", extra={
                        "run_id": run_id,
                        "tool_call_id": item["toolCall"]["id"],
                        "reason_code": str(error),
                    })
            return diff_workspace_manifests(manifest_before, manifest_after)

        review_scripts: tuple[ShellReviewScript, ...] | None = None
        rejection_feedback: str | None = None
        review_roots = (workspace, *workspace.additional_roots)

        def execute_shell_attempt(
            attempt: SandboxAttempt,
        ) -> tuple[dict[str, object], SandboxDenied | None]:
            nonlocal dependency_binding, dependency_environment, dependency_provenance
            nonlocal manifest_after, workspace_diff
            manifest_after = manifest_before
            if review_scripts is not None and collect_shell_review_scripts(command, cwd.path, review_roots) != review_scripts:
                return tool_error(
                    call.name, "file_version_conflict",
                    "A script changed after approval; review the current script before retrying.",
                ), None
            try:
                approved_cwd = runtime.implementation.prepare_shell(  # type: ignore[attr-defined]
                    cwd_value, cancel
                )
                if approved_cwd != cwd:
                    raise WorkspacePathError("workspace_identity_changed")
                verify_git_metadata_identities(workspace)
                if git_write_roots and resolve_git_write_roots(approved_cwd) != git_write_roots:
                    raise GitWriteAccessError("git_repository_identity_changed")
            except ToolCancelled:
                raise RuntimeCancelled from None
            except WorkspacePathError as error:
                return (
                    tool_error(
                        call.name,
                        error.code,
                        "Shell workspace changed before execution",
                    ),
                    None,
                )
            except GitWriteAccessError as error:
                return (
                    tool_error(
                        call.name,
                        str(error),
                        "Git repository changed before execution",
                    ),
                    None,
                )
            if dependency_binding is not None:
                coordinator = self.dependencies.runtime_dependencies
                assert coordinator is not None
                try:
                    dependency_binding = coordinator.verify_binding(
                        dependency_binding,
                        context_id=dependency_binding.context_id,
                        qualified_skill_id=dependency_skill_id,
                    )
                    dependency_environment = coordinator.shell_environment(
                        dependency_binding, resource_profile=dependency_profile,
                    )
                    dependency_provenance = coordinator.binding_provenance(
                        dependency_binding,
                        qualified_skill_id=dependency_skill_id,
                    )
                except RuntimeDependencyCatalogError as error:
                    return (
                        _dependency_binding_error_result(
                            call.name,
                            error.code,
                            "Runtime dependency binding changed before launch",
                        ),
                        None,
                    )
            try:
                shell_process_manager = self.dependencies.shell_process_manager
                if shell_process_manager is None:
                    raise RuntimeError("shell process manager is unavailable")
                launch = prepare_shell_launch_for_execution(
                    runtime.implementation.executor.workspace,  # type: ignore[attr-defined]
                    command,
                    approved_cwd,
                    attempt,
                    active_skill_roots=active_skill_roots,
                    dependency_environment=dependency_environment,
                    environment_policy=ShellEnvironmentRepository(self.dependencies.store.database).read().policy,
                    tty=shell_input.tty, columns=shell_input.columns, rows=shell_input.rows,
                )
                verify_git_metadata_identities(workspace)
                raw_result = shell_process_manager.start(
                    launch,
                    yield_time_ms=yield_time_ms,
                    wait_for_exit=False,
                    on_output=stream_safe_output,
                    cancel=cancel,
                    on_started=self.dependencies.mark_execution_started,
                    # The user can move the command to the background; new
                    # input ends the wait so the model sees it promptly.
                    release_key=str(item["toolCall"]["id"]),  # type: ignore[index]
                    should_release=new_input_arrived(BackgroundTaskRepository(self.dependencies.store.database), run_id),
                )
                self.dependencies.observe_execution_result(raw_result)
                if dependency_provenance is not None:
                    raw_result = _attach_dependency_provenance(
                        raw_result,
                        dependency_provenance,
                    )
            except GitWriteAccessError as error:
                return (
                    tool_error(
                        call.name,
                        str(error),
                        "Shell Git metadata changed before execution",
                    ),
                    None,
                )
            except ShellWorkspaceChangedError:
                result = workspace_changed_result(skill_invocation=skill_invocation)
                if dependency_provenance is not None:
                    result = _attach_dependency_provenance(result, dependency_provenance)
                return result, None
            except (HostShellUnavailableError, ShellProcessStartError):
                result = process_start_failed_result(
                    skill_invocation=skill_invocation,
                )
                if dependency_provenance is not None:
                    result = _attach_dependency_provenance(
                        result,
                        dependency_provenance,
                    )
                return result, None
            except (SeatbeltUnavailableError, MxcUnavailableError):
                result = sandbox_unavailable_result(
                    skill_invocation=skill_invocation,
                )
                if dependency_provenance is not None:
                    result = _attach_dependency_provenance(
                        result,
                        dependency_provenance,
                    )
                return result, None
            except RuntimeError as error:
                if str(error) != "shell_process_start_failed":
                    raise
                result = process_start_failed_result(
                    skill_invocation=skill_invocation,
                )
                if dependency_provenance is not None:
                    result = _attach_dependency_provenance(
                        result,
                        dependency_provenance,
                    )
                return result, None
            except PermissionError as error:
                result = tool_error(
                    call.name,
                    "process_start_failed",
                    "Shell process could not be started",
                )
                if skill_invocation is not None:
                    result_data = result.get("data")
                    if not isinstance(result_data, dict):
                        result_data = {}
                        result["data"] = result_data
                    result_data.update(skill_invocation.result_data())
                if dependency_provenance is not None:
                    result = _attach_dependency_provenance(
                        result,
                        dependency_provenance,
                    )
                denial = (
                    SandboxDenied(
                        category=SandboxDenialCategory.PROCESS,
                        summary="Seatbelt denied process start",
                        evidence=str(error),
                    )
                    if attempt.sandbox is SandboxType.MACOS_SEATBELT
                    and error.errno in {errno.EACCES, errno.EPERM}
                    else None
                )
                return result, denial
            if raw_result.get("data", {}).get("executionStatus") == "running":
                return bounded_tool_result(call.name, raw_result), None
            workspace_diff = observe_workspace(raw_result, cancel)
            raw_data = raw_result.get("data")
            if (
                raw_result.get("outcome") == "success"
                and attempt.sandbox is not SandboxType.NONE
                and isinstance(raw_data, dict)
                and raw_data.get("executionStatus") == "exited"
            ):
                raw_result["sideEffectsMayExist"] = False
            result = bounded_tool_result(
                call.name, attach_workspace_diff(raw_result, workspace_diff)
            )
            result = safe_tool_result(
                self.dependencies.sensitive,
                call.name,
                result,
                scan_output=False,
            )
            data = (
                result.get("data")
                if isinstance(result.get("data"), dict)
                else {}
            )
            denial = detect_sandbox_denial(
                sandboxed=attempt.sandbox is SandboxType.MACOS_SEATBELT,
                exit_code=(
                    data.get("exitCode")
                    if isinstance(data.get("exitCode"), int)
                    else None
                ),
                stdout=str(data.get("stdout", "")),
                stderr=str(data.get("stderr", "")),
            )
            return result, denial

        def gated_execute_shell_attempt(
            attempt: SandboxAttempt,
        ) -> tuple[dict[str, object], SandboxDenied | None]:
            return cast(
                tuple[dict[str, object], SandboxDenied | None],
                self.dependencies.run_exclusive_side_effect(
                    cancel=cancel,
                    execute=lambda: execute_shell_attempt(attempt),
                ),
            )

        def approve(request: OrchestratorApprovalRequest) -> bool:
            nonlocal review_scripts, review_roots, rejection_feedback
            summary = request.effective_permissions
            mode = (
                "unsandboxed"
                if request.approval_kind == "escalated"
                else "expanded_sandbox"
                if request.approval_kind == "additional_permissions"
                else "default_sandbox"
            )
            display_escalation_reason = (
                self.dependencies.sensitive.redact_for_presentation(
                    request.escalation_reason
                ).text
                if request.escalation_reason is not None
                else None
            )
            platform_label = _host_platform_label()
            description = {
                "kind": "command_execution",
                "summary": (
                    f"Run shell command without the {platform_label} sandbox"
                    if mode == "unsandboxed"
                    else "Run shell command with expanded sandbox permissions"
                    if mode == "expanded_sandbox"
                    else "Run shell command"
                ),
                "command": display_command,
                "cwd": display_cwd,
                "networkEnabled": bool(summary.get("networkEnabled")),
                "timeoutSeconds": timeout,
                "executionMode": mode,
                "sandboxPermissions": request.sandbox_permissions.value,
                "additionalReadAccess": summary.get("read", []),
                "additionalWriteAccess": summary.get("write", []),
                "additionalExecutableAccess": summary.get("execute", []),
                "additionalFileSystemAccess": [
                    entry.model_dump(mode="json", by_alias=True)
                    for entry in request.file_system_permissions
                ],
                "attemptOrdinal": request.attempt_ordinal,
                **(
                    {"reason": display_justification}
                    if display_justification is not None
                    else {}
                ),
                **(
                    {"escalationReason": display_escalation_reason}
                    if display_escalation_reason is not None
                    else {}
                ),
            }
            auto_review = self.dependencies.store.read_run(run_id).get("approvalMode") == "auto_review"
            if auto_review and not request.requires_human_confirmation:
                skill_roots = []
                for root in active_skill_roots:
                    try:
                        skill_roots.append(capture_directory_identity(root))
                    except WorkspacePathError:
                        continue
                review_roots = (workspace, *workspace.additional_roots, *skill_roots)
                review_scripts = collect_shell_review_scripts(command, cwd.path, review_roots)
            # Outside Seatbelt nothing enforces the Eidos core paths. Commands
            # that name them keep the reserved human confirmation.
            human_confirmation = request.requires_human_confirmation or (
                mode == "unsandboxed" and references_core_protected_scope(
                    command, cwd.path, base_permissions, review_scripts or (),
                )
            )
            if human_confirmation:
                description["requiresHumanConfirmation"] = True
            if human_confirmation or mode == "unsandboxed":
                description["riskWarning"] = (
                    t("此命令会开放受保护路径，或使用当前 {platform_label} 用户的权限在沙盒外执行。沙盒外命令及其子进程可能读取、修改工作区外文件并访问网络。批准仅适用于本次命令。", platform_label=platform_label)
                )
            # One approval of network access or Git metadata writes covers the
            # rest of the task, like a permission request. Auto review sees
            # grantScope and judges the grant for its full lifetime; reviewing
            # each later command again cost a model request and a failed retry.
            task_grant = (
                mode == "expanded_sandbox" and not human_confirmation
                and request.additional_permissions is not None
                and (shell_input.networkAccess is NetworkAccess.REQUEST
                     or shell_input.gitWriteAccess is GitWriteAccess.REQUEST)
            )
            if task_grant:
                description["grantScope"] = "run"
            review_evidence = {}
            if auto_review and not human_confirmation:
                review_evidence = {
                    "sandboxEnforced": mode != "unsandboxed",
                    "protectedEidosPaths": {
                        "privateData": [entry.path for entry in (
                            *base_permissions.permanent_denies, *base_permissions.hard_confidentiality_denies,
                        )],
                        "writeProtected": [path for path in base_permissions.protected_write_paths
                                           if path not in base_permissions.approval_write_roots],
                        "workspaceRoots": list(base_permissions.workspace_roots),
                        "ordinaryWriteApprovalRoots": list(base_permissions.approval_write_roots),
                    },
                    "reviewScriptEvidence": [{
                        "path": script.path,
                        "content": (self.dependencies.sensitive.redact_for_presentation(script.content).text
                                    if script.content is not None else None),
                        "truncated": script.truncated, "error": script.error,
                    } for script in review_scripts],
                }
            prepared = PreparedToolExecution(
                approval_description=description,
                transition_reason=(
                    "shell_escalation_approval"
                    if request.attempt_ordinal == 1
                    else "shell_approval"
                ),
                intent_preconditions={
                    "command": command,
                    "cwd": cwd_value,
                    "timeoutSeconds": timeout,
                    "sandboxPermissions": effective_sandbox_permissions.value,
                    "additionalPermissions": (
                        effective_additional_permissions.model_dump(
                            mode="json", by_alias=True, exclude_none=True
                        )
                        if effective_additional_permissions is not None
                        else None
                    ),
                    "workspaceIdentity": [
                        runtime.implementation.executor.workspace.device,  # type: ignore[attr-defined]
                        runtime.implementation.executor.workspace.inode,  # type: ignore[attr-defined]
                        runtime.implementation.executor.workspace.owner,  # type: ignore[attr-defined]
                    ],
                },
                approval_request={
                    **description,
                    "approvalKey": request.approval_key,
                    "effectivePermissions": request.effective_permissions,
                    **review_evidence,
                    **({"permissions": request.additional_permissions.model_dump(
                        mode="json", by_alias=True, exclude_none=True,
                    )} if task_grant and request.additional_permissions is not None else {}),
                },
                attempt_ordinal=request.attempt_ordinal,
                approval_kind=request.approval_kind,
            )
            approval = self.dependencies.authorize_side_effect(
                run_id=run_id,
                item=item,
                prepared=prepared,
                cancel=cancel,
            )
            # Keep the existing summary unless the person supplied feedback.
            rejection_feedback = (
                approval.feedback
                if approval.decision != "approve" and approval.feedback != APPROVAL_REJECTION_GUIDANCE
                else None
            )
            return approval.decision == "approve"

        def record_attempt(
            attempt: SandboxAttempt,
            status: str,
            result: dict[str, object] | None,
        ) -> None:
            self.dependencies.store.record_tool_attempt(
                str(item["id"]),
                ordinal=attempt.ordinal,
                sandbox_type=attempt.sandbox.value,
                sandbox_requested=attempt.sandbox_requested,
                effective_permissions=attempt.permissions.model_dump(
                    mode="json", by_alias=True
                ),
                profile_hash=attempt.profile_hash,
                escalation_reason=attempt.escalation_reason,
                status=status,
                result_code=(
                    str(result.get("code")) if result is not None else None
                ),
            )

        request = ShellOrchestrationRequest(
            shell_input,
            workspace,
            cwd,
            git_write_roots,
        )
        workspace_execution = PreparedToolExecution(
            approval_description={
                "kind": "command_execution",
                "summary": "Run shell command in the workspace sandbox",
            },
            transition_reason="workspace_shell_authorized",
            intent_preconditions={
                "authorization": "workspace_sandbox",
                "command": command,
                "cwd": cwd_value,
                "timeoutSeconds": timeout,
                "sandboxPermissions": effective_sandbox_permissions.value,
                "additionalPermissions": (
                    effective_additional_permissions.model_dump(
                        mode="json", by_alias=True, exclude_none=True
                    )
                    if effective_additional_permissions is not None
                    else None
                ),
                "workspaceIdentity": [
                    workspace.device,
                    workspace.inode,
                    workspace.owner,
                ],
            },
        )
        orchestration_runtime = (
            _BoundShellOrchestrationRuntime(gated_execute_shell_attempt)
            if dependency_binding is not None
            else ShellOrchestrationRuntime(gated_execute_shell_attempt)
        )
        orchestration = ToolOrchestrator().run(
            orchestration_runtime,
            request,
            OrchestratorContext(
                tool_call_id=str(item["toolCall"]["id"]),  # type: ignore[index]
                workspace_root=workspace.path,
                workspace_identity=(
                    workspace.device,
                    workspace.inode,
                    workspace.owner,
                ),
                cwd=cwd.path,
                timeout_seconds=timeout,
                cancel=cancel,
                base_permissions=base_permissions,
                granted_permissions=grants,
                execution_started=self.dependencies.execution_started,
                default_sandbox=default_sandbox,
            ),
            approve=approve,
            authorize_without_approval=lambda: (
                self.dependencies.authorize_workspace_side_effect(
                    item=item,
                    prepared=workspace_execution,
                )
            ),
            record_attempt=record_attempt,
        )
        result = orchestration.result
        if rejection_feedback and result.get("code") in {"user_rejected", "user_rejected_escalation"}:
            result["summary"] = rejection_feedback
        if isinstance(result.get("data"), dict):
            result["data"]["outputCallId"] = call.provider_call_id
        if result.get("data", {}).get("executionStatus") == "running":
            manager = self.dependencies.shell_process_manager
            assert manager is not None
            background = background_origin(
                result, explicit=shell_input.runInBackground,
                moved_by_user=manager.release_reason(str(result["data"]["sessionId"])) == "user",
            )
            if background is not None:
                result = mark_background(result, background)
                manager.mark_background(str(result["data"]["sessionId"]))
            session_id = str(result["data"]["sessionId"])
            initial_result = result

            def complete_command(terminal: dict[str, object]) -> dict[str, object]:
                terminal = {**initial_result, **terminal, "data": {**initial_result["data"], **terminal["data"]}}
                diff = observe_workspace(terminal, threading.Event())
                reconciliation_required = terminal.get("reconciliationRequired") is True
                terminal = attach_workspace_diff(terminal, diff)
                changed, diff_hash = diff.changed, diff.diff_hash
                exit_data = terminal["data"]
                terminal = safe_tool_result(
                    self.dependencies.sensitive,
                    "run_shell",
                    bounded_tool_result("run_shell", terminal),
                    scan_output=False,
                )
                if terminal.get("data", {}).get("executionStatus") != "exited":
                    terminal = tool_result(
                        "run_shell", "error", str(terminal.get("code", "output_capture_failed")),
                        "Shell output was withheld",
                        {"sessionId": session_id, "executionStatus": "exited",
                         "exitCode": exit_data.get("exitCode"), "termination": exit_data.get("termination"),
                         "outputCallId": call.provider_call_id, "outputComplete": False,
                         "outputCaptureError": "output_projection_failed",
                         "stdout": "", "stderr": "", "truncated": True, "workspaceChanged": changed},
                        side_effects_may_exist=True, reconciliation_required=reconciliation_required,
                    )
                terminal = self.dependencies.dispatcher.validate_result("run_shell", terminal)
                projection = self.dependencies.dispatcher.project_result("run_shell", terminal)
                mutation = self.dependencies.store.complete_shell_session_committed(
                    str(item["id"]), session_id, json.dumps(terminal, ensure_ascii=False),
                    json.dumps(projection.ui_result, ensure_ascii=False),
                    workspace_changed=changed, diff_hash=diff_hash,
                    post_hook_event=(self.dependencies.hooks.pending_post_tool(call, str(item["id"]), terminal)
                        if self.dependencies.hooks is not None else None),
                )
                self.dependencies.events.publish(mutation, item=mutation.value)
                return terminal

            manager.observe_exit(session_id, complete_command)
        if (
            result.get("data", {}).get("sandboxDenialCategory") == "network"
            and not cancel.is_set()
            and result.get("reconciliationRequired") is not True
            and self.dependencies.permissions is not None
            and not (base_permissions.network_enabled or (grants.network and grants.network.enabled is True))
        ):
            code = self.dependencies.permissions.request(
                run_id, item,
                AdditionalPermissionProfile(network=NetworkPermissions(enabled=True)),
                cancel, reason="The command was blocked by the network sandbox.",
                command=command, cwd=str(cwd.path), denial_category="network",
                completed_result=result,
            )
            result = network_permission_result(result, code)
        if workspace_diff is not None:
            result = attach_workspace_diff(result, workspace_diff)
        if result.get("code") in {"user_rejected", "user_rejected_escalation"}:
            return HandlerOutcome(
                tool_result(
                    call.name,
                    "declined",
                    "user_rejected",
                    APPROVAL_REJECTION_GUIDANCE,
                    result.get("data")
                    if isinstance(result.get("data"), dict)
                    else None,
                    side_effects_may_exist=(
                        result.get("sideEffectsMayExist") is True
                    ),
                    reconciliation_required=(
                        result.get("reconciliationRequired") is True
                    ),
                ),
                "declined",
                "failed",
            )
        if result["outcome"] == "success":
            self.dependencies.store.clear_rejects(run_id)
        item_status = (
            "completed"
            if result["outcome"] == "success"
            else "failed"
        )
        tool_status = (
            "completed"
            if result["outcome"] == "success"
            or result.get("code") in {"permission_granted_retry_required", "user_rejected_network"}
            or (
                result.get("code") == "shell_exit_nonzero"
                and result.get("reconciliationRequired") is not True
            )
            else "failed"
        )
        changed = workspace_diff.changed if workspace_diff is not None else False
        return HandlerOutcome(
            result,
            item_status,
            tool_status,
            workspace_changed=changed,
            diff_hash=(
                workspace_diff.diff_hash
                if changed and workspace_diff is not None
                else None
            ),
        )


_UPLOAD_SUMMARIES = {
    "browser_upload_invalid": "browser_file_upload needs 1-16 file paths",
    "browser_upload_outside_workspace": "Only files inside the current Workspace can be uploaded",
    "browser_upload_not_a_file": "Each upload path must be an existing regular file",
}


class ExternalToolHandler:
    def __init__(self, dependencies: _HandlerDependencies) -> None:
        self.dependencies = dependencies

    def execute(
        self,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        cancel: threading.Event,
        runtime: ExternalToolRuntime,
    ) -> HandlerOutcome:
        implementation = runtime.implementation
        connection = implementation.connection  # type: ignore[attr-defined]
        config = connection.config
        details = {
            "provenance": runtime.provenance.model_dump(
                mode="json", by_alias=True, exclude_none=True
            ),
            "permissionProfile": config.permission_profile,
            "timeoutSeconds": runtime.spec.timeout_seconds,
            "envNames": list(config.env_names),
        }
        prepared = PreparedToolExecution(
            approval_description={
                "kind": "external_tool",
                "summary": "Call an external MCP tool",
                "toolName": call.name,
                "arguments": call.arguments,
                **details,
            },
            transition_reason="external_approval",
            intent_preconditions={
                "toolName": call.name,
                "provenance": details.get("provenance"),
                "permissionProfile": details.get("permissionProfile"),
                "timeoutSeconds": details.get("timeoutSeconds"),
            },
        )
        def call_tool() -> dict[str, object]:
            return implementation.execute(call.arguments, cancel)

        execute: Callable[[], dict[str, object]] = call_tool
        browser = browser_call(implementation)
        grant: BrowserGrant | None = None
        if browser is not None:
            missing = chrome_missing(call.name, browser)
            if missing is not None:
                return HandlerOutcome(missing, "failed", "failed")
            execute = with_browser(call.name, browser, cancel, execute)
            prepared, grant, rejected = self._prepare_browser(run_id, call, browser, prepared, details, connection)
            if rejected is not None:
                return HandlerOutcome(rejected, "failed", "failed")
        pending = self.dependencies.store.typed_runtime_repository().read_pending_approval(run_id)
        # In request-approval mode an approved non-destructive tool is not
        # asked again in this task. Auto review keeps judging each call.
        tool_grant_scope = (
            browser is None and runtime.spec.approval_required
            and getattr(implementation, "destructive", True) is False
            # Run snapshots omit approvalMode when it is the default manual mode.
            and self.dependencies.store.read_run(run_id).get("approvalMode", "manual") == "manual"
        )
        content_hash = runtime.provenance.content_hash
        if tool_grant_scope and pending is None and self.dependencies.store.run_tool_granted(
            run_id, call.name, content_hash,
        ):
            verified = self.dependencies.execute_workspace_side_effect(
                item=item,
                prepared=prepared.model_copy(update={"intent_preconditions": {
                    **prepared.intent_preconditions,
                    "authorization": "run_tool_grant",
                }}),
                cancel=cancel,
                execute=execute,
            )
        elif grant is not None and pending is None:
            verified = self.dependencies.execute_workspace_side_effect(
                item=item,
                prepared=prepared.model_copy(update={"intent_preconditions": {
                    **prepared.intent_preconditions,
                    "authorization": "browser_session_grant",
                    "browserGrantId": grant.id,
                }}),
                cancel=cancel,
                execute=execute,
            )
        elif runtime.spec.approval_required or pending is not None:
            if tool_grant_scope:
                prepared = prepared.model_copy(update={"approval_description": {
                    **prepared.approval_description, "grantScope": "run",
                }})
            approval, verified = self.dependencies.execute_side_effect(
                run_id=run_id,
                item=item,
                prepared=prepared,
                cancel=cancel,
                execute=self._granting(run_id, item, browser, prepared, execute),
            )
            if approval.decision != "approve":
                return HandlerOutcome(
                    tool_result(
                        call.name,
                        "declined",
                        "user_rejected",
                        approval.feedback or APPROVAL_REJECTION_GUIDANCE,
                    ),
                    "declined",
                    "failed",
                )
        else:
            verified = self.dependencies.execute_workspace_side_effect(
                item=item,
                prepared=prepared.model_copy(update={"intent_preconditions": {
                    **prepared.intent_preconditions,
                    "authorization": "mcp_read_only",
                }}),
                cancel=cancel,
                execute=execute,
            )
        assert verified is not None
        result = verified.result
        if result["outcome"] == "success":
            self.dependencies.store.clear_rejects(run_id)
        status = "completed" if result["outcome"] == "success" else "failed"
        return HandlerOutcome(result, status, status, model_content=verified.model_content)

    def _prepare_browser(
        self,
        run_id: str,
        call: ModelToolCall,
        browser: BrowserCall,
        prepared: PreparedToolExecution,
        details: dict[str, object],
        connection: object,
    ) -> tuple[PreparedToolExecution, BrowserGrant | None, dict[str, object] | None]:
        """Choose the Session grant, a grant request or a per-call upload approval."""

        if self.dependencies.store.read_run(run_id).get("approvalMode") == "full_access":
            return prepared, None, None
        # With no paths, browser_file_upload only cancels the open file chooser.
        uploads = browser.tool_class is BrowserToolClass.FILE and bool(call.arguments.get("paths"))
        if uploads:
            roots = (
                Path(getattr(connection, "workspace_root")),
                *getattr(connection, "additional_workspace_roots", ()),
            )
            try:
                paths = upload_paths(call.arguments, roots)
            except BrowserUploadRejected as error:
                return prepared, None, tool_error(call.name, error.code, _UPLOAD_SUMMARIES[error.code])
            return prepared.model_copy(update={
                "approval_description": browser_upload_description(call.name, call.arguments, paths, details),
                "intent_preconditions": {**prepared.intent_preconditions, "uploadPaths": list(paths)},
            }), None, None
        if browser.tool_class is BrowserToolClass.READ:
            return prepared, None, None
        grants = BrowserGrantRepository(self.dependencies.store.database)
        grant = grants.active(grants.grant_session_for_run(run_id), browser.launch.profile)
        if grant is not None and grant.plugin_hash == bundled_browser_plugin_hash():
            return prepared, grant, None
        return prepared.model_copy(update={
            "approval_description": browser_access_description(
                call.name, call.arguments, details, browser.launch.profile, browser.launch.mode,
            ),
            "approval_kind": "additional_permissions",
            "transition_reason": "browser_access_approval",
        }), None, None

    def _granting(
        self,
        run_id: str,
        item: dict[str, object],
        browser: BrowserCall | None,
        prepared: PreparedToolExecution,
        execute: Callable[[], dict[str, object]],
    ) -> Callable[[], dict[str, object]]:
        """After a browser access approval, persist the Session grant before acting."""

        if browser is None or prepared.approval_description.get("kind") != "browser_access":
            return execute

        def run() -> dict[str, object]:
            grants = BrowserGrantRepository(self.dependencies.store.database)
            plugin_hash = bundled_browser_plugin_hash()
            provenance = prepared.intent_preconditions.get("provenance")
            version = provenance.get("sourceVersion") if isinstance(provenance, dict) else None
            if plugin_hash is not None and isinstance(version, str):
                mutation = grants.grant(
                    session_id=grants.grant_session_for_run(run_id),
                    plugin_id=BROWSER_PLUGIN_ID, plugin_version=version, plugin_hash=plugin_hash,
                    source_approval_id=grants.approved_source(str(item["id"])),
                    profile="user" if prepared.approval_description.get("profile") == "user" else "default",
                )
                if mutation.events:
                    self.dependencies.events.publish(mutation)
            return execute()

        return run


class EidosStateToolHandler:
    def __init__(self, dependencies: _HandlerDependencies) -> None:
        self.dependencies = dependencies

    def execute(
        self,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        cancel: threading.Event,
        runtime: EidosStateToolRuntime,
    ) -> HandlerOutcome:
        implementation = runtime.implementation
        # A local skill directory needs no download; only a URL source does.
        requires_network = getattr(implementation, "requires_network", None)
        if runtime.network_prepare and (requires_network is None or requires_network(call.arguments)):
            details = implementation.network_approval_details(  # type: ignore[attr-defined]
                call.arguments
            )
            network_execution = PreparedToolExecution(
                approval_description={
                    "kind": "network_access",
                    "summary": "Download a public GitHub skill",
                    "toolName": call.name,
                    "hosts": details.get("hosts", []),
                    "target": details.get("target", ""),
                },
                transition_reason="network_approval",
                intent_preconditions={
                    "toolName": call.name,
                    "hosts": details.get("hosts", []),
                    "target": details.get("target", ""),
                },
            )

            def download() -> dict[str, object]:
                return {
                    "prepared": implementation.download_eidos_state(  # type: ignore[attr-defined]
                        call.arguments, cancel
                    )
                }

            grants = self.dependencies.store.run_permission_grants(run_id)
            base = self.dependencies.base_permissions
            network_enabled = bool(
                (base is not None and base.network_enabled)
                or (grants.network is not None and grants.network.enabled is True)
            )
            pending = self.dependencies.store.typed_runtime_repository().read_pending_approval(run_id)
            pending_download = pending is not None and json.loads(pending.request_json).get("kind") == "network_access"
            if not pending_download:
                # Downloading a public Skill only fetches it for review. The
                # install approval below shows the content, so one decision
                # covers both steps. A pending legacy download approval still
                # resumes through the approval path; a pending install approval
                # is matched again after the same content is fetched.
                verified = self.dependencies.execute_workspace_side_effect(
                    item=item,
                    prepared=network_execution.model_copy(update={"intent_preconditions": {
                        **network_execution.intent_preconditions,
                        "authorization": (
                            "existing_network_permission" if network_enabled else "skill_review_download"
                        ),
                    }}),
                    cancel=cancel,
                    execute=download,
                )
            else:
                approval, verified = self.dependencies.execute_side_effect(
                    run_id=run_id,
                    item=item,
                    prepared=network_execution,
                    cancel=cancel,
                    execute=download,
                )
                if approval.decision != "approve":
                    return HandlerOutcome(
                        tool_result(
                            call.name,
                            "declined",
                            "user_rejected_network",
                            approval.feedback or APPROVAL_REJECTION_GUIDANCE,
                        ),
                        "declined",
                    )
            assert verified is not None
            prepared = verified.result["prepared"]
        else:
            prepared = implementation.prepare_eidos_state(  # type: ignore[attr-defined]
                call.arguments, cancel
            )
        if isinstance(prepared, dict):
            return HandlerOutcome(
                bounded_tool_result(call.name, prepared), "failed", "failed"
            )
        assert isinstance(prepared, SkillCreation)
        state_execution = PreparedToolExecution(
            approval_description={
                "kind": "file_change",
                "summary": f"Write {prepared.path}",
                "diff": prepared.diff,
            },
            approval_diff=prepared.diff,
            transition_reason="eidos_state_approval",
            intent_preconditions={
                "path": prepared.path,
                "qualifiedId": f"user:{prepared.name}",
                "contentHash": prepared.content_hash,
            },
        )
        approval, verified = self.dependencies.execute_side_effect(
            run_id=run_id,
            item=item,
            prepared=state_execution,
            cancel=cancel,
            execute=lambda: implementation.commit_eidos_state(  # type: ignore[attr-defined]
                prepared, cancel
            ),
        )
        if approval.decision == "reject":
            return HandlerOutcome(
                tool_result(
                    call.name,
                    "declined",
                    "user_rejected",
                    approval.feedback or APPROVAL_REJECTION_GUIDANCE,
                    {"path": prepared.path},
                ),
                "declined",
            )
        assert verified is not None
        result = verified.result
        if result["outcome"] == "success":
            self.dependencies.store.clear_rejects(run_id)
        status = "completed" if result["outcome"] == "success" else "failed"
        return HandlerOutcome(result, status, status)


_REMOTE_SHELL_SUMMARIES = {
    "ok": "Remote command exited successfully.",
    "ssh_command_failed": "Remote command reported an unsuccessful exit.",
    "ssh_connection_unavailable": "The SSH connection was removed.",
    "ssh_canceled": "The SSH request was canceled.",
    "ssh_timeout": "The SSH request timed out.",
    "ssh_host_key_mismatch": "The server did not prove the configured SSH host key.",
    "ssh_authentication_failed": "The SSH server rejected authentication.",
    "ssh_disconnected": "SSH disconnected during the remote command.",
    "ssh_exit_missing": "The SSH channel closed without a command exit report.",
    "ssh_exec_unconfirmed": "SSH did not confirm the remote command request.",
    "ssh_connection_failed": "The SSH connection failed before starting a command.",
    "ssh_agent_unavailable": "No usable keys are available in the local SSH agent.",
}


class ToolCallRuntime:
    """Owns validated ToolCall execution for one immutable Step."""

    def __init__(
        self,
        store: SessionStore,
        dispatcher: ToolDispatcher,
        approval: ApprovalCoordinator,
        events: RuntimeEvents,
        sensitive: SensitiveScanner,
        state_machine: RuntimePhaseTracker,
        *,
        shell_available: bool,
        base_permissions: BasePermissionProfile,
        async_kernel: RuntimeAsyncKernel | None = None,
        resource_registry: ResourceRegistry | None = None,
        shell_process_manager: ShellProcessManager | None = None,
        workspace_refresh: Callable[[threading.Event], object] | None = None,
        skill_access: SkillAccess | None = None,
        runtime_dependencies: RuntimeDependencyCoordinator | None = None,
        concurrency: ToolConcurrencyGate | None = None,
        collaboration: CollaborationApplication | None = None,
        hooks: HookService | None = None,
    ) -> None:
        self.store = store
        self.dispatcher = dispatcher
        self.events = events
        self.sensitive = sensitive
        self.state_machine = state_machine
        self.async_kernel = async_kernel
        self.skill_access = skill_access
        self.workspace_refresh = workspace_refresh
        self.shell_process_manager = shell_process_manager
        self.collaboration = collaboration
        self.inline_control_wait = False
        self.concurrency = concurrency or ToolConcurrencyGate()
        self.parallel_read_concurrency = ToolConcurrencyGate()
        self.controller = ToolExecutionController(
            store,
            dispatcher,
            self,
            events,
            sensitive,
            approval=approval,
            resource_registry=resource_registry,
            concurrency=self.concurrency,
            hooks=hooks,
        )
        self.permissions = PermissionRequests(store, approval, base_permissions)
        dependencies = _HandlerDependencies(
            store,
            dispatcher,
            events,
            sensitive,
            shell_available,
            self.controller.execute_side_effect,
            self.controller.authorize_side_effect,
            self.controller.execute_workspace_side_effect,
            self.controller.authorize_workspace_side_effect,
            run_exclusive_side_effect=self.controller.run_exclusive_side_effect,
            mark_execution_started=self.controller.mark_execution_started,
            execution_started=lambda: self.controller.execution_started,
            observe_execution_result=self.controller.observe_execution_result,
            resources=self.controller.resources,
            shell_process_manager=shell_process_manager,
            base_permissions=base_permissions,
            skill_access=self.skill_access,
            runtime_dependencies=runtime_dependencies,
            permissions=self.permissions,
            hooks=hooks,
        )
        self.read_runtime = ReadOnlyToolHandler(dependencies)
        self.workspace_runtime = FileChangeToolHandler(dependencies)
        self.shell_runtime = ShellToolHandler(dependencies)
        self.external_runtime = ExternalToolHandler(dependencies)
        self.eidos_state_runtime = EidosStateToolHandler(dependencies)


    def invoke_remote_shell(
        self, adapter: RemoteShellAdapter, run_id: str, item: dict[str, object],
        call: ModelToolCall, cancel: threading.Event,
    ) -> HandlerOutcome:
        request = RemoteShellInput.model_validate(call.arguments)
        target = adapter.target
        pending = self.store.typed_runtime_repository().read_pending_approval(run_id)
        if not adapter.is_active() and (pending is None or pending.item_id != str(item["id"])):
            return HandlerOutcome(
                tool_error(call.name, "ssh_connection_unavailable", "The SSH connection was removed."),
                "failed", "failed", execution_skipped=True,
            )
        description = {
            "kind": "command_execution", "summary": t("批准远端 SSH 命令"),
            "command": request.command, "cwd": target.directory,
            "timeoutSeconds": request.timeout_seconds, "networkEnabled": True,
            "remoteTarget": target.target().model_dump(mode="json", by_alias=True),
            "requiresHumanConfirmation": True,
            "riskWarning": t("远端命令可使用该账号的文件和网络权限。起始目录不限制访问范围。"),
        }
        approval = self.controller.authorize_side_effect(
            run_id=run_id, item=item, cancel=cancel,
            prepared=PreparedToolExecution(
                approval_description=description, transition_reason="remote_ssh_approval",
                intent_preconditions={"remoteConnectionId": target.id, "remoteDirectory": target.directory},
            ),
        )
        if approval.decision != "approve":
            return HandlerOutcome(
                tool_result(call.name, "declined", "user_rejected",
                            approval.feedback or APPROVAL_REJECTION_GUIDANCE),
                "declined", "failed",
            )
        if cancel.is_set():
            raise RuntimeCancelled

        def launch() -> RuntimeAsyncTask[SSHCommandResult]:
            if cancel.is_set():
                raise RuntimeCancelled
            return adapter.launch(run_id, request, cancel)

        task = self.controller.run_exclusive_side_effect(cancel, launch)
        task.wait()
        try:
            result = task.result()
        except Exception:
            self.controller.mark_execution_started()
            raise
        if result.started:
            self.controller.mark_execution_started()
        code = result.code
        outcome = "success" if code == "ok" else "interrupted" if code == "ssh_canceled" else "error"
        if result.unknown:
            summary = "SSH did not confirm how the remote command ended. Effects may exist. Inspect remote state before any new action."
        else:
            summary = _REMOTE_SHELL_SUMMARIES[code]
        status = "completed" if outcome == "success" else "canceled" if outcome == "interrupted" else "failed"
        return HandlerOutcome(
            tool_result(
                call.name, outcome, code, summary,
                {"exitCode": result.exit_status, "termination": result.exit_signal,
                 "stdout": result.stdout, "stderr": result.stderr, "truncated": result.output_truncated},
                data_model=RemoteShellResultData, side_effects_may_exist=result.started,
                reconciliation_required=result.unknown,
            ),
            status, status,
        )

    def invoke_read(
        self, runtime: AdapterToolRuntime, run_id: str,
        item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        return self.read_runtime.execute(run_id, item, call, cancel, runtime)

    def invoke_workspace_mutation(
        self, runtime: WorkspaceMutationRuntime, run_id: str,
        item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        return self.workspace_runtime.execute(
            run_id, item, call, cancel, runtime
        )

    def invoke_permission(self, runtime, run_id, item, call, cancel):
        request = RequestPermissionsInput.model_validate_json(json.dumps(call.arguments))
        code = self.permissions.request(run_id, item, request.permissions, cancel,
                                        reason=request.reason)
        success = code in {"permission_granted", "already_granted"}
        declined = code == "user_rejected"
        unavailable = self.permissions.unavailable_paths
        return HandlerOutcome(tool_result(
            call.name, "success" if success else "declined" if declined else "error",
            code, {
                "permission_granted": "Permissions granted for this run. Continue the task.",
                "already_granted": "The requested permissions are already granted.",
                "user_rejected": self.permissions.rejection_feedback or APPROVAL_REJECTION_GUIDANCE,
                "permission_not_requestable": (
                    unavailable_paths_summary(unavailable) if unavailable
                    else "These permissions cannot be requested."
                ),
            }[code],
        ), "completed" if success else "declined" if declined else "failed", "completed")

    def invoke_shell(
        self, runtime: ShellToolRuntime, run_id: str,
        item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        pending = self.store.typed_runtime_repository().read_pending_approval(run_id)
        saved = json.loads(pending.request_json) if pending is not None else {}
        if pending is not None and pending.item_id == item["id"] and "completedResult" in saved:
            result = saved["completedResult"]
            code = self.permissions.request(
                run_id, item, AdditionalPermissionProfile.model_validate_json(json.dumps(saved["permissions"])),
                cancel, reason=saved.get("reason"), command=saved.get("command"),
                cwd=saved.get("cwd"), denial_category=saved.get("denialCategory"),
                completed_result=result,
            )
            result = network_permission_result(result, code)
            data = result.get("data", {})
            return HandlerOutcome(
                result, "failed", "completed",
                workspace_changed=data.get("workspaceChanged") is True,
                diff_hash=data.get("workspaceDiffHash"),
            )
        return self.shell_runtime.execute(run_id, item, call, cancel, runtime)

    def invoke_web_search(
        self, runtime: WebSearchToolRuntime, run_id: str, item: dict[str, object],
        call: ModelToolCall, cancel: threading.Event,
    ) -> HandlerOutcome:
        from eidos_runtime.runtime.web_search import invoke_web_search
        return invoke_web_search(self, runtime, run_id, item, call, cancel)

    def invoke_external(
        self, runtime: ExternalToolRuntime, run_id: str,
        item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        return self.external_runtime.execute(
            run_id, item, call, cancel, runtime
        )

    def invoke_eidos_state(
        self, runtime: EidosStateToolRuntime, run_id: str,
        item: dict[str, object], call: ModelToolCall,
        cancel: threading.Event,
    ) -> HandlerOutcome:
        return self.eidos_state_runtime.execute(
            run_id, item, call, cancel, runtime
        )

    def validate(
        self, step: StepContext, sampling: SamplingOutcome
    ) -> ToolBatchOutcome:
        result = self.dispatcher.validate(
            ModelResponse(text=sampling.text, tool_calls=sampling.tool_calls),
            step.tool_snapshot.available_names,
            step.tool_snapshot.tool_set_hash,
        )
        if result.error_code is not None:
            return ToolBatchOutcome(
                status="validation_failed",
                error_code=result.error_code,
                protocol_diagnostic=result.protocol_diagnostic,
            )
        if not result.tool_calls:
            return ToolBatchOutcome(status="no_tools")
        for provider_call_id, reason in result.dropped_display_intents:
            # The stored record cannot tell an omitted description from a dropped one.
            logger.info("shell_display_intent_dropped", extra={
                "run_id": step.run_id, "provider_call_id": provider_call_id,
                "reason_code": reason,
            })
        return ToolBatchOutcome(status="ready", tool_calls=result.tool_calls)

    def execute(
        self,
        step: StepContext,
        tool_calls: tuple[ModelToolCall, ...],
        cancel: threading.Event,
    ) -> ToolBatchOutcome:
        self.state_machine.track(RuntimeState.TOOL_EXECUTING, "model_tool_calls")
        # A control call inside a batch retains its owner so later calls are
        # neither lost on suspension nor replayed when that owner resumes.
        self.inline_control_wait = False
        if (
            self.dispatcher.is_parallel_read_batch(tool_calls, step.tool_snapshot.available_names)
            and self._parallel_arguments_are_safe(tool_calls)
            and self.async_kernel is not None
        ):
            self.store.clear_sensitive_tool_inputs(step.run_id)
            return self._execute_parallel_reads(step, tool_calls, cancel)
        errors: list[str] = []
        successes: list[str] = []
        context_facts: list[str] = []
        batch_order = 0
        while batch_order < len(tool_calls):
            read_end = batch_order
            if self.async_kernel is not None:
                while read_end < len(tool_calls) and self.dispatcher.is_parallel_read_call(
                    tool_calls[read_end], step.tool_snapshot.available_names,
                ):
                    read_end += 1
            reads = tool_calls[batch_order:read_end]
            if len(reads) > 1 and self._parallel_arguments_are_safe(reads):
                self.store.clear_sensitive_tool_inputs(step.run_id)
                group = self._execute_parallel_reads(step, reads, cancel, batch_offset=batch_order)
                errors.extend(group.error_fingerprints)
                successes.extend(group.successful_tool_result_hashes)
                context_facts.extend(group.context_fact_ids)
                batch_order = read_end
                self.state_machine.track(RuntimeState.TOOL_EXECUTING, 'next_tool_batch_segment')
                continue
            call = tool_calls[batch_order]
            self.inline_control_wait = batch_order < len(tool_calls) - 1
            self._check_cancel(step.run_id, cancel)
            try:
                payload = _scan_tool_payload(self.sensitive, call)
                raw_payload = _scan_tool_payload(self.sensitive, ModelToolCall(
                    call.provider_call_id, call.name, call.raw_payload or call.payload,
                ))
            except SensitiveScanError:
                failures = self.store.record_sensitive_tool_input(step.run_id)
                self.store.complete_current_step(
                    step.run_id, "failed", reason="sensitive_tool_input"
                )
                if failures >= 2:
                    return ToolBatchOutcome(
                        status="sensitive_rejected",
                    )
                self.state_machine.track(RuntimeState.THINKING, "safe_tool_feedback")
                return ToolBatchOutcome(
                    status="sensitive_rejected",
                    error_code="sensitive_tool_input_rejected",
                    feedback=({
                        "type": "tool_error",
                        "code": "sensitive_tool_input_rejected",
                    },),
                )
            self.store.clear_sensitive_tool_inputs(step.run_id)
            display_intent = None
            if call.display_intent is not None:
                # Redact the whole text first; see MAX_SHELL_DISPLAY_INTENT_INPUT_LENGTH.
                display_intent = _fit_shell_display_intent(
                    self.sensitive.redact_for_presentation(call.display_intent).text
                )
            mutation = self.store.create_tool_item_committed(
                step.run_id,
                step.step_index,
                batch_order,
                call.provider_call_id,
                call.name,
                _serialize_tool_payload(payload),
                raw_arguments_json=_serialize_tool_payload(raw_payload),
                display_intent=display_intent,
                payload_kind=call.payload_kind,
                provenance=self.dispatcher.provenance(call.name),
                tool_set_hash=step.tool_snapshot.tool_set_hash,
            )
            item = mutation.value
            self.events.publish(mutation, item=item)
            effective_call = ModelToolCall(
                call.provider_call_id, call.name, payload, raw_payload=raw_payload
            )
            plan = self.dispatcher.plan(
                effective_call, step.tool_snapshot.binding(call.name),
                activation_required=(
                    call.name in step.tool_snapshot.deferred_names
                    and call.name not in step.tool_snapshot.available_names
                ),
            )
            assert (
                plan.descriptor is not None
                and plan.descriptor.execution_policy is not None
            )
            outcome = self.controller.execute(
                run_id=step.run_id,
                item=item,
                call=effective_call,
                plan=plan,
                cancel=cancel,
                deadline=None,
            )
            self._check_cancel(step.run_id, cancel)
            if outcome.activations:
                self.store.activate_tools(step.run_id, outcome.activations)
            if outcome.result.get("outcome") != "success":
                errors.append(_result_fingerprint(call.name, outcome.result, outcome.argument_validation))
            else:
                successes.append(
                    outcome.progress_fingerprint or _hash_json(outcome.result)
                )
                context_facts.append(_hash_json({
                    "toolName": call.name,
                    "payload": tool_payload_fingerprint_value(payload),
                    "resultFingerprint": (
                        outcome.progress_fingerprint or _hash_json(outcome.result)
                    ),
                }))
            batch_order += 1
        self.state_machine.track(RuntimeState.THINKING, "tool_batch_completed")
        facts = self.store.context_projection_facts(step.run_id)
        return ToolBatchOutcome(
            status="completed",
            error_fingerprints=tuple(errors),
            workspace_version=facts.workspace_version,
            diff_hash=facts.last_diff_hash,
            successful_tool_result_hashes=tuple(successes),
            context_fact_ids=tuple(context_facts),
            reconciliation_epoch=facts.reconciliation_epoch,
        )

    def _parallel_arguments_are_safe(
        self, calls: tuple[ModelToolCall, ...]
    ) -> bool:
        try:
            return all(
                _scan_tool_payload(self.sensitive, call) == call.payload
                for call in calls
            )
        except SensitiveScanError:
            return False

    def _execute_parallel_reads(
        self,
        step: StepContext,
        calls: tuple[ModelToolCall, ...],
        cancel: threading.Event,
        *, batch_offset: int = 0,
    ) -> ToolBatchOutcome:
        pending: list[tuple[dict[str, object], ModelToolCall]] = []
        for batch_order, call in enumerate(calls, start=batch_offset):
            self._check_cancel(step.run_id, cancel)
            mutation = self.store.create_tool_item_committed(
                step.run_id,
                step.step_index,
                batch_order,
                call.provider_call_id,
                call.name,
                json.dumps(
                    call.arguments,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
                raw_arguments_json=_serialize_tool_payload(_scan_tool_payload(
                    self.sensitive, ModelToolCall(call.provider_call_id, call.name,
                                                 call.raw_payload or call.payload),
                )),
                payload_kind=call.payload_kind,
                provenance=self.dispatcher.provenance(call.name),
                tool_set_hash=step.tool_snapshot.tool_set_hash,
            )
            pending.append((mutation.value, call))
            self.events.publish(mutation, item=mutation.value)

        batch_cancel = threading.Event()

        class BatchCancellation(threading.Event):
            def is_set(self) -> bool:
                return (
                    super().is_set()
                    or cancel.is_set()
                    or batch_cancel.is_set()
                )

            def wait(self, timeout: float | None = None) -> bool:
                if self.is_set():
                    return True
                return batch_cancel.wait(
                    0.05 if timeout is None else min(timeout, 0.05)
                ) or self.is_set()

        controlled_cancel = BatchCancellation()

        def run(entry: tuple[dict[str, object], ModelToolCall]) -> HandlerOutcome:
            item, call = entry
            try:
                plan = self.dispatcher.plan(
                    call, step.tool_snapshot.binding(call.name)
                )
                assert (
                    plan.descriptor is not None
                    and plan.descriptor.execution_policy is not None
                )
                with self.parallel_read_concurrency.acquire(
                    plan.descriptor.execution_policy.concurrency,
                    controlled_cancel,
                ):
                    return self.controller.execute(
                        run_id=step.run_id,
                        item=item,
                        call=call,
                        plan=plan,
                        cancel=controlled_cancel,
                        deadline=None,
                    )
            except RuntimeCancelled:
                raise
            except ToolInfrastructureError:
                raise
            except Exception:
                return HandlerOutcome(
                    tool_error(call.name, "tool_execution_failed", "Tool execution failed"),
                    "failed",
                    "failed",
                )

        async def coordinate() -> tuple[HandlerOutcome, ...]:
            results: list[HandlerOutcome | None] = [None] * len(pending)
            infrastructure_errors: dict[int, ToolInfrastructureError] = {}
            runtime_cancellations: set[int] = set()

            async def worker(
                index: int,
                entry: tuple[dict[str, object], ModelToolCall],
            ) -> None:
                try:
                    results[index] = await anyio.to_thread.run_sync(run, entry)
                except ToolInfrastructureError as error:
                    infrastructure_errors[index] = error
                    batch_cancel.set()
                except RuntimeCancelled:
                    batch_cancel.set()
                    runtime_cancellations.add(index)

            async with anyio.create_task_group() as group:
                for index, entry in enumerate(pending):
                    group.start_soon(worker, index, entry)

            if infrastructure_errors:
                self.store.complete_current_step(
                    step.run_id,
                    "failed",
                    reason="TOOL_INFRASTRUCTURE_FAILURE",
                )
                raise infrastructure_errors[min(infrastructure_errors)]
            if runtime_cancellations:
                raise RuntimeCancelled
            if any(result is None for result in results):
                raise ToolInfrastructureError("parallel tool result missing")
            return tuple(result for result in results if result is not None)

        assert self.async_kernel is not None
        try:
            outcomes = self.async_kernel.call(coordinate)
        except AsyncKernelClosedError as error:
            self.store.complete_current_step(
                step.run_id,
                "failed",
                reason="TOOL_INFRASTRUCTURE_FAILURE",
            )
            raise ToolInfrastructureError(
                "runtime async kernel is unavailable"
            ) from error

        errors: list[str] = []
        successes: list[str] = []
        context_facts: list[str] = []
        for (item, call), outcome in zip(pending, outcomes, strict=True):
            self._check_cancel(step.run_id, cancel)
            if outcome.activations:
                self.store.activate_tools(step.run_id, outcome.activations)
            if outcome.result.get("outcome") != "success":
                errors.append(_result_fingerprint(call.name, outcome.result, outcome.argument_validation))
            else:
                successes.append(
                    outcome.progress_fingerprint or _hash_json(outcome.result)
                )
                context_facts.append(_hash_json({
                    "toolName": call.name,
                    "payload": tool_payload_fingerprint_value(call.payload),
                    "resultFingerprint": (
                        outcome.progress_fingerprint or _hash_json(outcome.result)
                    ),
                }))
        self.state_machine.track(RuntimeState.THINKING, "tool_batch_completed")
        facts = self.store.context_projection_facts(step.run_id)
        return ToolBatchOutcome(
            status="completed",
            error_fingerprints=tuple(errors),
            workspace_version=facts.workspace_version,
            diff_hash=facts.last_diff_hash,
            successful_tool_result_hashes=tuple(successes),
            context_fact_ids=tuple(context_facts),
            reconciliation_epoch=facts.reconciliation_epoch,
        )

    def _check_cancel(self, run_id: str, cancel: threading.Event) -> None:
        if cancel.is_set() or self.store.read_run(run_id)["status"] in {
            "canceled",
            "interrupted",
        }:
            raise RuntimeCancelled


def _result_fingerprint(
    tool_name: str, result: dict[str, object],
    validation: ToolArgumentValidationResult | None = None,
) -> str:
    identity = {
        "toolName": tool_name,
        "outcome": result.get("outcome"),
        "code": result.get("code"),
    }
    if result.get("code") == "invalid_arguments" and validation is not None:
        # Values and prose do not count as a different correction attempt.
        identity["validation"] = {"path": validation.path, "reason": validation.reason_code}
    return _hash_json(identity)


def _hash_json(value: object) -> str:
    return hashlib.sha256(json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")).hexdigest()
