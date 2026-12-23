from __future__ import annotations

import threading
from typing import Literal

from eidos_runtime.models import EidosFrozenStrictModel

from eidos_runtime.db.storage import SessionStore
from eidos_runtime.infrastructure import local_files
from eidos_runtime.runtime.approval import ApprovalCoordinator, APPROVAL_REJECTION_GUIDANCE
from eidos_runtime.runtime.permission_policy import PermissionDisposition, PermissionPolicyEvaluator
from eidos_runtime.sandbox.permissions import (
    AdditionalPermissionProfile, BasePermissionProfile, canonical_permissions,
    current_grants, materialize_effective_profile,
)
from eidos_runtime.sandbox.sensitive import default_scanner
from eidos_runtime.i18n import t


class PermissionIntent(EidosFrozenStrictModel):
    kind: Literal["permission_request"] = "permission_request"
    summary: str = "Allow additional permissions for this run"
    permissions: AdditionalPermissionProfile
    grant_scope: Literal["run"] = "run"
    reason: str | None = None
    command: str | None = None
    cwd: str | None = None
    denial_category: str | None = None


class PermissionRequests:
    def __init__(self, store: SessionStore, approval: ApprovalCoordinator,
                 base: BasePermissionProfile) -> None:
        self.store = store
        self.approval = approval
        self.base = base
        # Feedback from the last rejected request, for the tool result.
        self.rejection_feedback: str | None = None
        # Requested paths that do not exist or have no single location.
        self.unavailable_paths: tuple[str, ...] = ()

    def request(self, run_id: str, item: dict[str, object],
                permissions: AdditionalPermissionProfile, cancel: threading.Event,
                *, reason: str | None = None, command: str | None = None,
                cwd: str | None = None, denial_category: str | None = None,
                completed_result: dict[str, object] | None = None) -> str:
        self.rejection_feedback = None
        self.unavailable_paths = ()
        if self.base.full_access:
            return "already_granted"
        unavailable = unavailable_permission_paths(permissions)
        if unavailable:
            # A grant binds an existing location. Name the paths so the model
            # can request an existing directory or leave them out.
            self.unavailable_paths = unavailable
            return "permission_not_requestable"
        try:
            canonical = canonical_permissions(permissions)
            assert canonical is not None
            permissions = canonical.model_copy(update={
                "file_system": tuple(sorted(canonical.file_system, key=lambda entry: (
                    entry.path, entry.access.value, entry.recursive,
                ))),
            })
            materialize_effective_profile(self.base, permissions, allow_protected=True)
        except (OSError, ValueError, RuntimeError):
            return "permission_not_requestable"
        decision = PermissionPolicyEvaluator().evaluate(
            self.base, current_grants(self.store.run_permission_grants(run_id)), permissions,
        )
        pending = self.store.typed_runtime_repository().read_pending_approval(run_id)
        if decision.disposition is not PermissionDisposition.ASK and pending is None:
            return decision.reason_code
        scanner = default_scanner()
        intent = PermissionIntent(
            permissions=permissions,
            reason=(scanner.redact_for_presentation(reason).text if reason is not None else None),
            command=(scanner.redact_for_presentation(command).text if command is not None else None),
            cwd=(scanner.redact_for_presentation(cwd).text if cwd is not None else None),
            denial_category=denial_category,
        )
        description = intent.to_wire_dict()
        if decision.requires_human_confirmation:
            description["requiresHumanConfirmation"] = True
            description["riskWarning"] = t("此请求会开放受保护路径。操作可能读取私有数据，或修改 Eidos 数据、Runtime、系统 Skill 和 Git metadata。权限持续到当前任务结束。")
        outcome = self.approval.request(
            run_id, item, description, cancel, request={**description, **(
                {"completedResult": completed_result} if completed_result is not None else {}
            )},
            transition_reason="permission_request",
        )
        if outcome.decision != "approve":
            self.rejection_feedback = outcome.feedback
        return "permission_granted" if outcome.decision == "approve" else "user_rejected"


MAX_REPORTED_UNAVAILABLE_PATHS = 8
MAX_REPORTED_PATH_CHARS = 512


def unavailable_permission_paths(permissions: AdditionalPermissionProfile | None) -> tuple[str, ...]:
    """Return requested paths that cannot be bound to one existing location."""
    if permissions is None:
        return ()
    missing: list[str] = []
    for entry in permissions.file_system:
        try:
            local_files.canonical_path(entry.path)
        except (OSError, RuntimeError):
            if entry.path not in missing:
                missing.append(entry.path)
    return tuple(missing)


def unavailable_paths_summary(paths: tuple[str, ...]) -> str:
    shown = ", ".join(
        path if len(path) <= MAX_REPORTED_PATH_CHARS else path[:MAX_REPORTED_PATH_CHARS - 3] + "..."
        for path in paths[:MAX_REPORTED_UNAVAILABLE_PATHS]
    )
    if len(paths) > MAX_REPORTED_UNAVAILABLE_PATHS:
        shown += ", ..."
    return (
        f"These paths do not exist or have no single location: {shown}. "
        "Nothing was requested. Request an existing directory, such as the nearest "
        "existing parent, or leave these paths out."
    )


def network_permission_result(result: dict[str, object], code: str) -> dict[str, object]:
    granted = code in {"permission_granted", "already_granted"}
    return {**result, "outcome": "error", "code": (
        "permission_granted_retry_required" if granted
        else "user_rejected_network" if code == "user_rejected" else code
    ), "summary": (
        "Network permission was granted for this run. Retry the command; "
        "ordinary run_shell now inherits network access. The command was not replayed."
        if granted else APPROVAL_REJECTION_GUIDANCE if code == "user_rejected"
        else "Network permission cannot be requested."
    )}
