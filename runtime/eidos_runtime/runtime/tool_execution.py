from __future__ import annotations

from concurrent.futures import CancelledError
from dataclasses import dataclass, replace
from eidos_runtime.domain.planning import PlanningSuspended
from eidos_runtime.domain.collaboration import AgentSuspended
from enum import StrEnum
import json
import logging
import sqlite3
import threading
import time
from typing import Callable, TYPE_CHECKING, TypeVar

from pydantic import BaseModel, ConfigDict

from eidos_runtime.runtime.cancellation import DeadlineCancellation as _DeadlineCancellation
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.db.errors import InvalidRunStateError, StorageError
from eidos_runtime.db.invariants import RuntimeInvariantError
from eidos_runtime.domain.approval_policy import ApprovalReview
from eidos_runtime.domain.tool_content import ToolContentSnapshot
from eidos_runtime.model.client import FunctionToolPayload, ModelToolCall
from eidos_runtime.model.client import CustomToolPayload
from eidos_runtime.domain.hooks import HookStopRequested
from eidos_runtime.runtime.hooks import HookService, compatible_tool_input, rewritten_arguments
from eidos_runtime.runtime.approval import (
    ApprovalCoordinator,
    ApprovalOutcome,
    ApprovalTransportError,
)
from eidos_runtime.runtime.contracts import RuntimeCancelled
from eidos_runtime.runtime.errors import (
    bounded_tool_result,
    safe_tool_result,
    tool_error,
    tool_result,
)
from eidos_runtime.runtime.events import RuntimeEvents
from eidos_runtime.runtime.resource_registry import (
    ResourceRegistry,
    ResourceRegistryError,
    RuntimeResourceKind,
)
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.runtime.tool_dispatcher import ToolDispatchPlan, ToolDispatcher
from eidos_runtime.sandbox.sensitive import SensitiveScanner
from eidos_runtime.tools.contracts import GENERIC_PROJECTOR, RunShellInput
from eidos_runtime.tools.search import TOOL_SEARCH_NAME
from eidos_runtime.tools.registry import (
    ToolArgumentValidationResult,
    ToolConcurrencyPolicy,
    VerifiedToolOutput,
)
from eidos_runtime.telemetry.tracing import (
    finish_tool_call,
    record_current_exception,
    tool_call_span,
)
from eidos_runtime.i18n import t

if TYPE_CHECKING:
    from eidos_runtime.runtime.async_kernel import RuntimeAsyncTask


logger = logging.getLogger("eidos.runtime")

_T = TypeVar("_T")


def _result_requires_reconciliation(result: dict[str, object]) -> bool:
    """Read the canonical reconciliation fact from a tool result.

    The envelope field is authoritative for current results. The nested field
    remains accepted only while older persisted and extension results exist.
    """
    if "reconciliationRequired" in result:
        return result["reconciliationRequired"] is True
    data = result.get("data")
    return (
        isinstance(data, dict)
        and data.get("reconciliationRequired") is True
    )


def _explicit_reconciliation_required(
    result: dict[str, object],
) -> bool | None:
    """Return an explicitly reported reconciliation fact, if present."""
    if "reconciliationRequired" in result:
        value = result["reconciliationRequired"]
        return value if isinstance(value, bool) else None
    data = result.get("data")
    if isinstance(data, dict) and "reconciliationRequired" in data:
        value = data["reconciliationRequired"]
        return value if isinstance(value, bool) else None
    return None


def _invalid_arguments_summary(
    validation: ToolArgumentValidationResult,
    tool_name: str = "",
) -> str:
    details = []
    if validation.path is not None:
        details.append(f"field={validation.path}")
    if validation.reason_code is not None:
        details.append(f"reason={validation.reason_code}")
    if validation.maximum is not None:
        details.append(f"maximum={validation.maximum}")
    if validation.minimum is not None:
        details.append(f"minimum={validation.minimum}")
    if validation.actual is not None:
        details.append(f"actual={validation.actual}")
    summary = "Invalid tool arguments: " + ", ".join(details or ["invalid_arguments"])
    if len(validation.issues) > 1:
        summary += "; " + "; ".join(
            f"field={issue.path}, reason={issue.reason_code}"
            for issue in validation.issues[1:]
        )
    if tool_name == "request_user_input":
        summary += (
            ' No question was submitted. Use {"questions":[{"id":"constraints",'
            '"question":"Any constraints?","type":"text"}]}. '
            'Keep question fields inside questions[] and option labels inside options[]. '
            'For text, omit options and recommendedOptionId; for choices, use '
            'single_select or multi_select with 2–6 options. '
            'Correct the arguments and resubmit; do not infer a user answer.'
        )
    if tool_name == "apply_patch":
        summary += (
            ' No files were changed by this call. Expected {"patch":"*** Begin Patch\\n'
            '*** Update File: example.txt\\n@@\\n-old\\n+new\\n*** End Patch"}. '
            "The patch value must be a string; changes/chunks are not accepted. "
            "Submit corrected arguments using the current tool definition."
        )
    return summary


class ToolInfrastructureError(RuntimeError):
    pass




class ToolConcurrencyGate:
    """Run-local, cancellation-aware gate for short execution windows."""

    def __init__(self) -> None:
        self._condition = threading.Condition()
        self._active = 0
        self._exclusive = False
        self._keys: set[str] = set()

    def acquire(
        self,
        policy: ToolConcurrencyPolicy,
        cancel: threading.Event,
    ) -> "_ToolPermit":
        keys = set((*policy.resource_keys, *policy.exclusive_keys))
        with self._condition:
            while (
                self._exclusive
                or policy.mode == "exclusive" and self._active > 0
                or bool(self._keys & keys)
                or self._active >= policy.max_concurrency
            ):
                if cancel.is_set():
                    raise RuntimeCancelled
                self._condition.wait(0.05)
            if cancel.is_set():
                raise RuntimeCancelled
            self._active += 1
            self._exclusive = policy.mode == "exclusive"
            self._keys.update(keys)
        return _ToolPermit(self, keys)

    def _release(self, keys: set[str]) -> None:
        with self._condition:
            self._active -= 1
            self._exclusive = False
            self._keys.difference_update(keys)
            self._condition.notify_all()

    @property
    def active_permits(self) -> int:
        with self._condition:
            return self._active


_EXCLUSIVE_SIDE_EFFECT_POLICY = ToolConcurrencyPolicy(
    mode="exclusive", max_concurrency=1
)


class _ToolPermit:
    def __init__(self, gate: ToolConcurrencyGate, keys: set[str]) -> None:
        self._gate = gate
        self._keys = keys
        self._closed = False

    def __enter__(self) -> "_ToolPermit":
        return self

    def __exit__(self, *_error: object) -> None:
        if not self._closed:
            self._closed = True
            self._gate._release(self._keys)


_INFRASTRUCTURE_ERRORS = (
    StorageError,
    sqlite3.Error,
    InvalidRunStateError,
    RuntimeInvariantError,
    ResourceRegistryError,
)


@dataclass(frozen=True)
class HandlerOutcome:
    result: dict[str, object]
    item_status: str
    tool_status: str = "completed"
    activations: tuple[str, ...] = ()
    workspace_changed: bool = False
    diff_hash: str | None = None
    item: dict[str, object] | None = None
    progress_fingerprint: str | None = None
    argument_validation: ToolArgumentValidationResult | None = None
    model_content: ToolContentSnapshot | None = None
    # Internal preparation fact, never inferred from a tool's code or payload.
    execution_skipped: bool = False


class ToolExecutionPhase(StrEnum):
    VALIDATING = "validating"
    PREPARING = "preparing"
    WAITING_APPROVAL = "waiting_approval"
    INTENT_COMMITTED = "intent_committed"
    EXECUTING = "executing"
    VERIFYING = "verifying"
    COMMITTING = "committing"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELED = "canceled"
    UNCERTAIN = "uncertain"


class PreparedToolExecution(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)

    approval_description: dict[str, object]
    intent_preconditions: dict[str, object]
    transition_reason: str
    approval_diff: str = ""
    base_sha256: str | None = None
    approval_request: dict[str, object] | None = None
    attempt_ordinal: int = 0
    approval_kind: str = "tool"


class VerifiedToolExecutionResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)

    result: dict[str, object]
    model_content: ToolContentSnapshot | None = None


class ToolExecutionController:
    """Owns one validated ToolCall from dispatch through terminal commit."""

    def __init__(
        self,
        store: SessionStore,
        dispatcher: ToolDispatcher,
        runtime_context: object,
        events: RuntimeEvents,
        sensitive: SensitiveScanner,
        *,
        approval: ApprovalCoordinator | None = None,
        monotonic=time.monotonic,
        resource_registry: ResourceRegistry | None = None,
        concurrency: ToolConcurrencyGate | None = None,
        hooks: HookService | None = None,
    ) -> None:
        self.store = store
        self.dispatcher = dispatcher
        self.runtime_context = runtime_context
        self.events = events
        self.sensitive = sensitive
        self.approval = approval
        self.monotonic = monotonic
        self.resources = resource_registry or ResourceRegistry()
        self.concurrency = concurrency or ToolConcurrencyGate()
        self.hooks = hooks
        self._execution_state = threading.local()

    @property
    def current_phase(self) -> ToolExecutionPhase | None:
        return getattr(self._execution_state, "phase", None)

    @property
    def execution_started(self) -> bool:
        return getattr(self._execution_state, "effects_started", False)

    def mark_execution_started(self) -> None:
        self._execution_state.effects_started = True
        self._execution_state.result_known = False
        self._execution_state.phase = ToolExecutionPhase.EXECUTING

    def observe_execution_result(self, result: dict[str, object]) -> None:
        if result.get("sideEffectsMayExist") is True:
            self._execution_state.effects_started = True
        required = _explicit_reconciliation_required(result)
        if required is not None:
            self._execution_state.result_known = not required
            if required:
                self._execution_state.effects_started = True

    def _execution_uncertain(self) -> bool:
        return self.execution_started and not getattr(self._execution_state, "result_known", False)

    def begin_durable_intent(
        self,
        item_id: str,
        preconditions: dict[str, object],
        *,
        approval_required: bool = True,
    ) -> str:
        intent_id = self.store.begin_durable_intent(
            item_id,
            preconditions=preconditions,
            approval_required=approval_required,
        )
        self._execution_state.intent_started = True
        return intent_id

    def execute_workspace_side_effect(
        self,
        *,
        item: dict[str, object],
        prepared: PreparedToolExecution,
        cancel: threading.Event | None = None,
        execute: Callable[[], dict[str, object]],
        verify: Callable[[dict[str, object]], VerifiedToolExecutionResult] | None = None,
    ) -> VerifiedToolExecutionResult:
        self.authorize_workspace_side_effect(item=item, prepared=prepared)
        return self.run_exclusive_side_effect(
            cancel=cancel,
            execute=lambda: self._execute_authorized_side_effect(execute, verify),
        )

    def run_exclusive_side_effect(
        self,
        cancel: threading.Event | None,
        execute: Callable[[], _T],
    ) -> _T:
        """Serialize only this Run's commit/launch window, not process lifetime."""
        with self.concurrency.acquire(
            _EXCLUSIVE_SIDE_EFFECT_POLICY,
            cancel or threading.Event(),
        ):
            return execute()

    def run_async_side_effect(
        self, cancel: threading.Event, launch: Callable[[], RuntimeAsyncTask[_T]],
    ) -> _T:
        def start() -> RuntimeAsyncTask[_T]:
            if cancel.is_set():
                raise RuntimeCancelled
            self.mark_execution_started()
            return launch()

        task = self.run_exclusive_side_effect(cancel, start)
        try:
            while not task.wait(0.05):
                if cancel.is_set():
                    raise RuntimeCancelled
            if cancel.is_set():
                raise RuntimeCancelled
            return task.result()
        except CancelledError:
            raise RuntimeCancelled from None
        finally:
            if not task.done():
                task.cancel()
                task.wait(5)

    def _execute_authorized_side_effect(
        self,
        execute: Callable[[], dict[str, object] | VerifiedToolOutput],
        verify: Callable[[dict[str, object] | VerifiedToolOutput], VerifiedToolExecutionResult] | None,
    ) -> VerifiedToolExecutionResult:
        self.mark_execution_started()
        raw = execute()
        self._execution_state.phase = ToolExecutionPhase.VERIFYING
        verified = (
            verify(raw)
            if verify is not None
            else VerifiedToolExecutionResult(result=raw.result, model_content=raw.model_content)
            if isinstance(raw, VerifiedToolOutput)
            else VerifiedToolExecutionResult(result=raw)
        )
        self._execution_state.result_known = _explicit_reconciliation_required(verified.result) is not True
        self.observe_execution_result(verified.result)
        return verified

    def authorize_workspace_side_effect(
        self,
        *,
        item: dict[str, object],
        prepared: PreparedToolExecution,
    ) -> None:
        run_id = item.get("runId")
        full_access = bool(run_id and self.store.read_run(str(run_id)).get("approvalMode") == "full_access")
        # Older versions briefly persisted full-access approvals. Recover that
        # existing record without creating a new wait or requesting a decision.
        tool = item.get("toolCall")
        if full_access and isinstance(tool, dict) and tool.get("approvalStatus") == "pending":
            mutation = self.store.resolve_approval_committed(
                str(item["id"]), "approve", None,
                review=ApprovalReview(source="mode", decision="approve",
                    reason_code="legacy_full_access", rationale=t("恢复旧版完全访问执行，未请求审批。")),
            )
            self.events.publish(mutation, run=self.store.read_run(str(run_id)), item=mutation.value)
        if not self._execution_state.intent_started:
            self.begin_durable_intent(
                str(item["id"]),
                {key: value for key, value in prepared.intent_preconditions.items() if key != "authorization"}
                if full_access else prepared.intent_preconditions,
                approval_required=False,
            )
            self._execution_state.authorized_effects += 1
        self._execution_state.phase = ToolExecutionPhase.INTENT_COMMITTED
        if not self.store.side_effect_authorized(str(item["id"])):
            raise RuntimeError("tool execution contract violation")

    def execute_side_effect(
        self,
        *,
        run_id: str,
        item: dict[str, object],
        prepared: PreparedToolExecution,
        cancel: threading.Event,
        execute: Callable[[], dict[str, object]],
        verify: Callable[[dict[str, object]], VerifiedToolExecutionResult] | None = None,
    ) -> tuple[ApprovalOutcome, VerifiedToolExecutionResult | None]:
        approval = self.authorize_side_effect(
            run_id=run_id,
            item=item,
            prepared=prepared,
            cancel=cancel,
        )
        if approval.decision != "approve":
            return approval, None
        return approval, (
            self.run_exclusive_side_effect(
                cancel,
                lambda: self._execute_authorized_side_effect(execute, verify),
            )
        )

    def authorize_side_effect(
        self,
        *,
        run_id: str,
        item: dict[str, object],
        prepared: PreparedToolExecution,
        cancel: threading.Event,
    ) -> ApprovalOutcome:
        if self.store.read_run(run_id).get("approvalMode") == "full_access":
            if cancel.is_set():
                raise RuntimeCancelled
            self.authorize_workspace_side_effect(item=item, prepared=prepared)
            return ApprovalOutcome(decision="approve", feedback=None, item=item)
        if self.approval is None:
            raise RuntimeError("tool execution approval coordinator is unavailable")
        self._execution_state.phase = ToolExecutionPhase.WAITING_APPROVAL
        approval = self.approval.request(
            run_id,
            item,
            prepared.approval_description,
            cancel,
            diff=prepared.approval_diff,
            base_sha256=prepared.base_sha256,
            transition_reason=prepared.transition_reason,
            request=prepared.approval_request,
            attempt_ordinal=prepared.attempt_ordinal,
            approval_kind=prepared.approval_kind,
        )
        if approval.decision != "approve":
            return approval
        if not self._execution_state.intent_started:
            self.begin_durable_intent(
                str(item["id"]), prepared.intent_preconditions
            )
            self._execution_state.authorized_effects += 1
        self._execution_state.phase = ToolExecutionPhase.INTENT_COMMITTED
        if not self.store.side_effect_authorized(str(item["id"])):
            raise RuntimeError("tool execution contract violation")
        return approval

    def execute(
        self,
        *,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        plan: ToolDispatchPlan,
        cancel: threading.Event,
        deadline: float | None,
    ) -> HandlerOutcome:
        tool_call = item.get("toolCall")
        rejection = None
        if (self.hooks is not None and call.name not in {"write_stdin", "control_shell"}
                and (validation := self.dispatcher.validate_execution(call, plan)) is not None
                and validation.valid):
            arguments = {"patch": call.payload.input} if isinstance(call.payload, CustomToolPayload) else call.arguments
            name, aliases, compatible = compatible_tool_input(call.name, arguments)
            checked = self.hooks.dispatch("PreToolUse", "pre:" + str(item["id"]), cancel,
                names=aliases, fields={"tool_name": name, "tool_use_id": call.provider_call_id, "tool_input": compatible})
            if checked.stop:
                raise HookStopRequested
            if checked.deny:
                rejection = "\n".join(checked.feedback) or "A configured Hook denied this tool call."
            elif checked.updated_input is not None:
                updated = rewritten_arguments(call.name, checked.updated_input)
                payload = CustomToolPayload(input=str(updated["patch"])) if isinstance(call.payload, CustomToolPayload) else FunctionToolPayload(arguments=updated)
                call = ModelToolCall(call.provider_call_id, call.name, payload, raw_payload=call.raw_payload or call.payload)
                plan = self.dispatcher.plan(call, plan.binding)
                if call.name == "run_shell" and isinstance(tool_call, dict):
                    rewritten = self.dispatcher.validate_execution(call, plan)
                    if rewritten is not None and rewritten.valid:
                        before = validation.normalized_arguments or {}
                        after = rewritten.normalized_arguments or {}
                        command = after.get("command")
                        command_changed = isinstance(command, str) and command != before.get("command")
                        cwd_changed = after.get("cwd", ".") != before.get("cwd", ".")
                        if command_changed or cwd_changed:
                            # Keep the original execution record for approval recovery.
                            display_command = (
                                self.sensitive.redact_for_presentation(command).text[:16 * 1024]
                                if isinstance(command, str) and command_changed else None
                            )
                            if tool_call.get("displayIntent") or tool_call.get("displayCommand") != display_command:
                                mutation = self.store.record_shell_display_rewrite(str(item["id"]), display_command)
                                item = mutation.value
                                self.events.publish(mutation, item=item)
        call_id = call.provider_call_id
        if isinstance(tool_call, dict) and isinstance(tool_call.get("id"), str):
            call_id = tool_call["id"]
        with tool_call_span(run_id, call.name, call_id) as span:
            outcome = self._execute(
                run_id=run_id,
                item=item,
                call=call,
                plan=plan,
                cancel=cancel,
                deadline=deadline,
                hook_rejection=rejection,
            )
            finish_tool_call(span, outcome)
            return outcome

    def _execute(
        self,
        *,
        run_id: str,
        item: dict[str, object],
        call: ModelToolCall,
        plan: ToolDispatchPlan,
        cancel: threading.Event,
        deadline: float | None,
        hook_rejection: str | None = None,
    ) -> HandlerOutcome:
        started = self.monotonic()
        effective_deadline = min(
            deadline if deadline is not None else float("inf"),
            started + plan.timeout_seconds,
        )
        controlled_cancel = _DeadlineCancellation(
            cancel, effective_deadline, self.monotonic
        )
        runtime = (
            plan.descriptor.runtime
            if plan.descriptor is not None and not plan.activation_required else None
        )
        self._execution_state.intent_started = self.store.side_effect_authorized(str(item["id"]))
        self._execution_state.authorized_effects = int(self._execution_state.intent_started)
        # A resumed authorized call may have crossed its execution boundary.
        # A newly committed Intent alone never marks execution as started.
        self._execution_state.effects_started = self._execution_state.intent_started
        self._execution_state.result_known = False
        self._execution_state.cleanup_attempted = False
        self._execution_state.phase = ToolExecutionPhase.VALIDATING
        resource = self.resources.register(
            RuntimeResourceKind.TOOL_EXECUTION,
            owner_id=str(item["id"]),
            deadline=effective_deadline,
            cancel=cancel.set,
        )
        resource.start()
        try:
            raise_after_commit = False
            reason = controlled_cancel.reason
            if reason is not None:
                outcome = self._interrupted(
                    call, plan, reason, uncertain=False
                )
            elif hook_rejection is not None:
                outcome = HandlerOutcome(tool_result(call.name, "rejected", "hook_denied", hook_rejection), "declined", "completed")
            elif plan.activation_required:
                outcome = HandlerOutcome(
                    tool_error(
                        call.name,
                        "tool_not_activated",
                        f"Tool {call.name} is not activated. No tool was executed. "
                        + (
                            f'Call {TOOL_SEARCH_NAME} with query="{call.name}", wait for its result, '
                            "then call the tool in a later step."
                            if self.dispatcher.has_tool(TOOL_SEARCH_NAME) else
                            "This historical call was outside its original step tool set. "
                            "Use the tools advertised for a new step; do not replay this call."
                        ),
                    ),
                    "completed",
                )
            elif (validation := self.dispatcher.validate_execution(call, plan)) is None or not validation.valid:
                if validation is not None:
                    outcome = HandlerOutcome(
                        tool_error(
                            call.name,
                            "invalid_arguments",
                            _invalid_arguments_summary(validation, call.name),
                        ),
                        "completed",
                        argument_validation=validation,
                    )
                else:
                    outcome = HandlerOutcome(
                        tool_error(
                            call.name,
                            "TOOL_EXECUTION_FAILED",
                            "Tool call validation failed",
                        ),
                        "failed",
                        "failed",
                    )
            else:
                self._execution_state.phase = ToolExecutionPhase.PREPARING
                if runtime is None:
                    outcome = HandlerOutcome(
                        tool_error(
                            call.name,
                            "TOOL_EXECUTION_FAILED",
                            "Tool is unavailable",
                        ),
                        "failed",
                        "failed",
                    )
                else:
                    try:
                        hit_fault("tool_block")
                        outcome = runtime.invoke(
                            self.runtime_context,
                            run_id,
                            item,
                            call,
                            controlled_cancel,
                        )
                        if not isinstance(outcome, HandlerOutcome):
                            raise RuntimeError("invalid tool runtime outcome")
                        self.observe_execution_result(outcome.result)
                        hit_fault("tool_late_result")
                        execution_skipped = (
                            outcome.execution_skipped
                            and not self.execution_started
                            and not outcome.workspace_changed
                            and not _result_requires_reconciliation(outcome.result)
                        )
                        if (
                            plan.side_effect != "none"
                            and self._execution_state.authorized_effects == 0
                            and (
                                (outcome.result.get("outcome") == "success"
                                 and not execution_skipped)
                                or outcome.result.get(
                                    "sideEffectsMayExist"
                                ) is True
                            )
                        ):
                            self.mark_execution_started()
                            outcome = HandlerOutcome(
                                tool_result(
                                    call.name,
                                    "error",
                                    "TOOL_EXECUTION_CONTRACT_VIOLATION",
                                    "Tool execution contract was violated",
                                    side_effects_may_exist=True,
                                    reconciliation_required=True,
                                ),
                                "failed",
                                "failed",
                            )
                    except RuntimeCancelled:
                        raise_after_commit = True
                        outcome = self._interrupted(
                            call,
                            plan,
                            controlled_cancel.reason or "cancel",
                            uncertain=self._execution_uncertain(),
                        )
                    except (PlanningSuspended, AgentSuspended):
                        raise
                    except ApprovalTransportError:
                        raise
                    except _INFRASTRUCTURE_ERRORS as error:
                        raise ToolInfrastructureError(
                            "TOOL_INFRASTRUCTURE_FAILURE"
                        ) from error
                    except Exception as error:
                        record_current_exception(error)
                        logger.exception("Tool execution failed phase=%s execution_started=%s",
                                         self.current_phase, self.execution_started)
                        contract_violation = (
                            "tool execution contract violation" in str(error)
                        )
                        outcome = HandlerOutcome(
                            tool_result(
                                call.name,
                                "error",
                                (
                                    "TOOL_EXECUTION_CONTRACT_VIOLATION"
                                    if contract_violation
                                    else "TOOL_EXECUTION_FAILED"
                                ),
                                (
                                    "Tool execution contract was violated"
                                    if contract_violation
                                    else f"Tool execution failed (phase={self.current_phase}, error={type(error).__name__})"
                                ),
                                side_effects_may_exist=self.execution_started,
                                reconciliation_required=self._execution_uncertain(),
                            ),
                            "failed",
                            "failed",
                        )
                    reason = controlled_cancel.reason
                    if (
                        reason is not None
                        and not _already_interrupted(outcome.result, reason)
                    ):
                        interrupted = self._interrupted(
                            call,
                            plan,
                            reason,
                            uncertain=self._execution_uncertain(),
                        )
                        known_automation = (
                            plan.descriptor is not None
                            and plan.descriptor.provenance.kind == "builtin"
                            and plan.descriptor.provenance.source_id == "eidos.automation"
                            and outcome.result.get("sideEffectsMayExist") is True
                            and outcome.result.get("reconciliationRequired") is False
                        )
                        if call.name == "run_shell" or plan.side_effect == "workspace" or known_automation:
                            # Normal validation and bounds still apply; shell output
                            # remains raw in the aggregate result.
                            interrupted.result["data"] = outcome.result.get("data", {})
                        if known_automation:
                            interrupted.result["summary"] = t("计划已保存，当前对话已停止。")
                            interrupted.result["reconciliationRequired"] = False
                        interrupted.result["sideEffectsMayExist"] = (
                            self.execution_started or outcome.workspace_changed
                        )
                        outcome = replace(
                            outcome,
                            result=interrupted.result,
                            item_status=interrupted.item_status,
                            tool_status=interrupted.tool_status,
                        )
            if outcome.workspace_changed or outcome.diff_hash is not None:
                enriched = dict(outcome.result)
                data = dict(
                    enriched.get("data")
                    if isinstance(enriched.get("data"), dict)
                    else {}
                )
                data["workspaceChanged"] = outcome.workspace_changed
                if outcome.diff_hash is not None:
                    data["workspaceDiffHash"] = outcome.diff_hash
                enriched["data"] = data
                outcome = replace(outcome, result=enriched)
            if self.approval is not None and self.store.read_run(run_id).get("approvalMode") == "auto_review":
                if outcome.result.get("code") in {"user_rejected", "user_rejected_network", "user_rejected_escalation"}:
                    review = self.approval.last_review
                    decided_item = self.store.read_item(str(item["id"]))
                    feedback = decided_item.get("toolCall", {}).get("approvalFeedback")
                    if review is not None and review.source == "manual":
                        # The user decided after review fallback or high-risk
                        # confirmation; report it as the user's rejection.
                        if feedback:
                            outcome = replace(outcome, result={**outcome.result, "summary": feedback})
                    else:
                        outcome = replace(outcome, result={
                            **outcome.result,
                            "code": review.reason_code if review is not None else "auto_review_rejected",
                            "summary": feedback or (review.rationale + " Do not repeat or circumvent the refused action." if review else "Automatic approval review rejected this request. Do not repeat or circumvent it."),
                        })
            if (
                call.name == "run_shell"
                and plan.descriptor is not None
                and plan.descriptor.input_model is RunShellInput
                and isinstance(call.raw_payload, FunctionToolPayload)
            ):
                ignored = RunShellInput.ignored_argument_names(call.raw_payload.arguments)
                if ignored:
                    names = ", ".join(
                        name if name.isascii() and name.isidentifier() and len(name) <= 64
                        else "<nonstandard field name>"
                        for name in ignored[:8]
                    )
                    if len(ignored) > 8:
                        names += ", ..."
                    names = self.sensitive.redact_for_presentation(names).text
                    reason = RunShellInput.discarded_permission_reason(call.raw_payload.arguments)
                    data = outcome.result.get("data")
                    started = isinstance(data, dict) and "executionStatus" in data
                    outcome = replace(outcome, result={
                        **outcome.result,
                        "summary": (
                            f"{outcome.result.get('summary', '')} "
                            f"Ignored invalid or unknown run_shell arguments: {names}. "
                            + (
                                f"The permission request was dropped because {reason}"
                                + ("; the command used default permissions. " if started else ". ")
                                if reason is not None else ""
                            )
                            + "These fields had no effect; follow the schema or omit them."
                        ),
                    })
            # Contract failure cannot erase an already-authorized side effect.
            try:
                outcome = replace(
                    outcome,
                    result=self._validate_result(plan, outcome.result),
                )
            except (TypeError, ValueError):
                effects_possible = (
                    self.execution_started
                    or outcome.result.get("sideEffectsMayExist") is True
                )
                outcome = replace(
                    outcome,
                    result=tool_result(
                        call.name,
                        "error",
                        "TOOL_RESULT_CONTRACT_VIOLATION",
                        "Tool returned data that violated its contract",
                        side_effects_may_exist=effects_possible,
                        reconciliation_required=self._execution_uncertain(),
                    ),
                    item_status="failed",
                    tool_status="failed",
                    workspace_changed=(
                        outcome.workspace_changed if effects_possible else False
                    ),
                )
            explicit_reconciliation = _explicit_reconciliation_required(
                outcome.result
            )
            result_data_model = (
                plan.descriptor.result_data_model
                if plan.descriptor is not None
                else None
            )
            result = safe_tool_result(
                self.sensitive,
                call.name,
                bounded_tool_result(
                    call.name,
                    outcome.result,
                    data_model=result_data_model,
                ),
                data_model=result_data_model,
                scan_output=call.name not in {
                    "list_files",
                    "read_file",
                    "read_file_range",
                    "search_text",
                    "run_shell",
                    "write_stdin",
                    "control_shell",
                    "read_tool_output",
                    "apply_patch",
                },
            )
            if result.get("code") == "sensitive_content_rejected":
                effects_possible = (
                    self.execution_started
                    or outcome.result.get("sideEffectsMayExist") is True
                )
                if plan.side_effect != "none" or effects_possible:
                    result = tool_result(
                        call.name,
                        "error",
                        "sensitive_content_rejected",
                        "Tool output was withheld",
                        side_effects_may_exist=effects_possible,
                        reconciliation_required=(
                            effects_possible
                            and explicit_reconciliation is not False
                        ),
                    )
                outcome = replace(
                    outcome, item_status="failed", tool_status="failed"
                )
            if result.get("code") == "tool_result_too_large":
                effects_possible = (
                    self.execution_started
                    or outcome.result.get("sideEffectsMayExist") is True
                )
                result = tool_result(
                    call.name,
                    "error",
                    "TOOL_OUTPUT_TOO_LARGE",
                    "Tool result exceeded the safe size limit",
                    side_effects_may_exist=effects_possible,
                    reconciliation_required=(
                        effects_possible
                        and explicit_reconciliation is not False
                    ),
                )
                outcome = replace(outcome, item_status="failed", tool_status="failed")
            outcome = replace(outcome, result=result)
            try:
                outcome = replace(
                    outcome,
                    result=self._validate_result(plan, outcome.result),
                )
                projection = self._project_result(plan, outcome.result)
            except (TypeError, ValueError):
                effects_possible = (
                    self.execution_started
                    or outcome.result.get("sideEffectsMayExist") is True
                )
                outcome = replace(
                    outcome,
                    result=tool_result(
                        call.name,
                        "error",
                        "TOOL_RESULT_PROJECTION_FAILED",
                        "Tool result could not be projected safely",
                        side_effects_may_exist=effects_possible,
                        reconciliation_required=self._execution_uncertain(),
                    ),
                    item_status="failed",
                    tool_status="failed",
                )
                outcome = replace(
                    outcome,
                    result=self._validate_result(plan, outcome.result),
                )
                projection = GENERIC_PROJECTOR.project(
                    plan.descriptor, outcome.result
                )
            if not call.name.startswith("memory_") and len(json.dumps(outcome.result, ensure_ascii=False).encode("utf-8")) > 16 * 1024:
                projection = projection.model_copy(update={"model_result": {
                    **projection.model_result,
                    "readBack": {"tool": "read_tool_output", "callId": call.provider_call_id,
                        "itemId": str(item["id"]), "stream": "result"},
                }})
            outcome = replace(
                outcome,
                progress_fingerprint=projection.progress_fingerprint,
            )
            if runtime is not None:
                self._execution_state.cleanup_attempted = True
                try:
                    runtime.cleanup(
                        self.runtime_context,
                        str(self.current_phase or ToolExecutionPhase.VERIFYING),
                    )
                except Exception as error:
                    raise ToolInfrastructureError(
                        "TOOL_CLEANUP_FAILED"
                    ) from error
            self._execution_state.phase = ToolExecutionPhase.COMMITTING
            duration_ms = max(0, int((self.monotonic() - started) * 1000))
            post_hook_event = None
            if (self.hooks is not None and call.name not in {"write_stdin", "control_shell"} and hook_rejection is None
                    and (validation := self.dispatcher.validate_execution(call, plan)) is not None
                    and validation.valid):
                if call.name != "run_shell" or outcome.result.get("data", {}).get("executionStatus") != "running":
                    post_hook_event = self.hooks.pending_post_tool(call, str(item["id"]), outcome.result)
            mutation = self.store.complete_tool_item_once_committed(
                str(item["id"]),
                json.dumps(
                    outcome.result,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
                model_result_json=json.dumps(
                    projection.model_result,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
                ui_result_json=json.dumps(
                    projection.ui_result,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
                progress_fingerprint=projection.progress_fingerprint,
                item_status=outcome.item_status,
                tool_status=outcome.tool_status,
                workspace_changed=outcome.workspace_changed,
                diff_hash=outcome.diff_hash,
                duration_ms=duration_ms,
                model_content=(outcome.model_content if outcome.result.get("outcome") == "success" else None),
                post_hook_event=post_hook_event,
            )
            self.events.publish(
                mutation,
                item=mutation.value,
            )
            if call.name == "run_shell":
                manager = getattr(self.runtime_context, "shell_process_manager", None)
                data = outcome.result.get("data")
                if manager is not None and isinstance(data, dict) and data.get("executionStatus") == "running":
                    manager.commit(str(data["sessionId"]))
            self._execution_state.phase = (
                ToolExecutionPhase.COMPLETED
                if outcome.tool_status == "completed"
                else ToolExecutionPhase.CANCELED
                if outcome.result.get("code") == "TOOL_CANCELED"
                else ToolExecutionPhase.UNCERTAIN
                if _result_requires_reconciliation(outcome.result)
                else ToolExecutionPhase.FAILED
            )
            if raise_after_commit:
                raise RuntimeCancelled
            if self.hooks is not None and post_hook_event is not None:
                self.hooks.flush(cancel)
            return replace(outcome, item=mutation.value)
        except ToolInfrastructureError:
            try:
                infrastructure_result = tool_result(
                    call.name,
                    "error",
                    "TOOL_INFRASTRUCTURE_FAILURE",
                    "Tool infrastructure failed",
                    side_effects_may_exist=self.execution_started,
                    reconciliation_required=self._execution_uncertain(),
                )
                infrastructure_projection = self._project_result(
                    plan, infrastructure_result
                )
                mutation = self.store.complete_tool_item_once_committed(
                    str(item["id"]),
                    json.dumps(
                        infrastructure_result,
                        ensure_ascii=False,
                        separators=(",", ":"),
                        sort_keys=True,
                    ),
                    model_result_json=json.dumps(
                        infrastructure_projection.model_result,
                        ensure_ascii=False,
                        separators=(",", ":"),
                        sort_keys=True,
                    ),
                    ui_result_json=json.dumps(
                        infrastructure_projection.ui_result,
                        ensure_ascii=False,
                        separators=(",", ":"),
                        sort_keys=True,
                    ),
                    progress_fingerprint=(
                        infrastructure_projection.progress_fingerprint
                    ),
                    item_status="failed",
                    tool_status="failed",
                    workspace_changed=False,
                    diff_hash=None,
                    duration_ms=max(
                        0, int((self.monotonic() - started) * 1000)
                    ),
                )
                self.events.publish(
                    mutation,
                    item=mutation.value,
                )
            except _INFRASTRUCTURE_ERRORS:
                logger.exception(
                    "Tool infrastructure terminalization failed"
                )
            raise
        except _INFRASTRUCTURE_ERRORS as error:
            raise ToolInfrastructureError(
                "TOOL_INFRASTRUCTURE_FAILURE"
            ) from error
        finally:
            if (
                runtime is not None
                and not getattr(
                    self._execution_state, "cleanup_attempted", False
                )
            ):
                try:
                    runtime.cleanup(
                        self.runtime_context,
                        str(
                            self.current_phase
                            or ToolExecutionPhase.FAILED
                        ),
                    )
                except Exception:
                    logger.exception("Tool runtime cleanup failed")
            self._execution_state.intent_started = False
            self._execution_state.authorized_effects = 0
            self._execution_state.cleanup_attempted = False
            resource.close()

    def _validate_result(
        self, plan: ToolDispatchPlan, result: dict[str, object]
    ) -> dict[str, object]:
        if plan.descriptor is None:
            raise ValueError("tool_contract_unavailable")
        validated = plan.descriptor.validate_result(result)
        if validated.get("toolName") != plan.descriptor.spec.name:
            raise ValueError("tool_result_name_mismatch")
        return validated

    def _project_result(
        self, plan: ToolDispatchPlan, result: dict[str, object]
    ):
        if plan.descriptor is None or plan.descriptor.projector is None:
            raise ValueError("tool_contract_unavailable")
        return plan.descriptor.projector.project(plan.descriptor, result)

    @staticmethod
    def _interrupted(
        call: ModelToolCall,
        plan: ToolDispatchPlan,
        reason: str,
        *,
        uncertain: bool | None = None,
    ) -> HandlerOutcome:
        canceled = reason == "cancel"
        uncertain = plan.side_effect != "none" if uncertain is None else uncertain
        return HandlerOutcome(
            tool_result(
                call.name,
                "error",
                "TOOL_CANCELED" if canceled else "TOOL_TIMEOUT",
                "Tool was canceled" if canceled else "Tool timed out",
                side_effects_may_exist=uncertain,
                reconciliation_required=uncertain,
            ),
            "canceled" if canceled else "failed",
            "canceled" if canceled else "failed",
        )


def _already_interrupted(result: dict[str, object], reason: str) -> bool:
    code = str(result.get("code", "")).lower()
    return (
        reason == "cancel"
        and ("cancel" in code or result.get("outcome") == "canceled")
    ) or (
        reason == "timeout"
        and ("timeout" in code or "timed_out" in code)
    )
