from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from eidos_runtime.memory.repository import MemoryRejected

from eidos_runtime.domain.planning import PlanningSuspended
from eidos_runtime.domain.collaboration import AgentSuspended, CollaborationRejected, CollaborationState, WaitAgents
from eidos_runtime.db.errors import RunCompletionDeferred
from eidos_runtime.persistence.planning import PlanningRepository
from eidos_runtime.persistence.context_management import ContextManagementRepository

from collections.abc import Iterator
from contextlib import contextmanager
import logging
import json
from pathlib import Path
import threading
import time

from pydantic import JsonValue, TypeAdapter

from eidos_runtime.domain.capacity import CapacityExceeded
from typing import TYPE_CHECKING, Callable, Protocol

from eidos_runtime.context.builder import (
    ContextBuild,
    ContextBuilder,
    MAX_CONTEXT_RECOVERY_LEVEL,
)
from eidos_runtime.context.budget import estimate_model_request_budget
from eidos_runtime.context.project_rules import ProjectRuleResolver
from eidos_runtime.persistence.rule_paths import RulePathRepository
from eidos_runtime.context.compactor import (
    ContextCompactionError, ContextCompactor,
)
from eidos_runtime.context.policy import AUTO_COMPACTION_KEEP_ITEMS, context_thresholds
from eidos_runtime.context.repository import RunRepositoryContext
from eidos_runtime.db.storage import (
    ContextLimitExceeded,
    InvalidRunStateError,
    SessionStore,
)
from eidos_runtime.model.client import ModelClient
from eidos_runtime.domain.approval_policy import FULL_ACCESS_WARNING_VERSION
from eidos_runtime.domain.run_termination import RunTermination
from eidos_runtime.domain.long_task import LongTaskStatus, SafePoint
from eidos_runtime.runtime.long_task import compute_permission_snapshot_hash, observe_git_head
from eidos_runtime.runtime.approval import ApprovalCoordinator, ApprovalDecision
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel
from eidos_runtime.runtime.contracts import (
    LoopAction,
    LoopDecision,
    RunContext,
    RuntimeCancelled,
    SampleBoundaryAction,
    SamplingOutcome,
    StepContext,
    ToolBatchOutcome,
)
from eidos_runtime.runtime.decision import LoopDecisionEngine
from eidos_runtime.runtime.events import RuntimeEvents
from eidos_runtime.runtime.finalizer import RunFinalizer
from eidos_runtime.runtime.hooks import HookService
from eidos_runtime.runtime.hook_lifecycle import HookLifecycle
from eidos_runtime.domain.hooks import HookBinding, HookStopRequested
from eidos_runtime.tools.registry import ToolConcurrencyPolicy
from eidos_runtime.persistence.collaboration import CollaborationRepository
from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
from eidos_runtime.runtime.background_tasks import sync_background
from eidos_runtime.runtime.loop_guard import (
    LoopGuard,
    context_fact_frontier_hash,
    tool_call_fingerprint,
)
from eidos_runtime.runtime.lifecycle import (
    LoopLifecycle,
    LoopLifecycleEvent,
    LoopStage,
)
from eidos_runtime.runtime.protocol_diagnostics import ProtocolDiagnostic, undeclared_tool_feedback
from eidos_runtime.runtime.run_resources import RunResourceError, RunResources
from eidos_runtime.runtime.shell_process_manager import ShellProcessManager, ShellSessionFinalizationError
from eidos_runtime.runtime.resource_registry import ResourceRegistry
from eidos_runtime.infrastructure.browser_host import BrowserHost
from eidos_runtime.runtime.runtime_dependencies import RuntimeDependencyCatalog
from eidos_runtime.runtime.sampling import (
    SamplingAuthenticationFailed,
    SamplingCapacityExceeded,
    SamplingCancelled,
    SamplingMemoryRevoked,
    SamplingContextExceeded,
    SamplingError,
    SamplingInvalidRequest,
    SamplingProtocolError,
    SamplingRateLimited,
    SamplingRetryableError,
    SamplingRuntime,
)
from eidos_runtime.runtime.state_machine import RuntimePhaseTracker, RuntimeState
from eidos_runtime.runtime.step_context import StepContextFactory
from eidos_runtime.repo_intelligence.query import RepositoryTaskQueryBuilder
from eidos_runtime.runtime.resolution import RuleResolutionSnapshot, canonical_sha256
from eidos_runtime.runtime.tool_runtime import ToolCallRuntime
from eidos_runtime.runtime.tool_execution import (
    ToolConcurrencyGate,
    ToolInfrastructureError,
)
from eidos_runtime.telemetry.tracing import (
    finish_run,
    run_span,
)
from eidos_runtime.sandbox.sensitive import (
    SensitiveScanError,
    SensitiveScanner,
    default_scanner,
)
from eidos_runtime.sandbox.permissions import (
    BasePermissionProfile,
    materialize_effective_profile,
)
from eidos_runtime.sandbox.windows_mxc import current_mxc_helper
from eidos_runtime.model.instructions import StepPermissionPolicy
from eidos_runtime.i18n import t




logger = logging.getLogger("eidos.runtime")

if TYPE_CHECKING:
    from eidos_runtime.application.collaboration import CollaborationApplication
    from eidos_runtime.application.context import ContextApplication


class RepositoryWorkspaceRuntimePort(Protocol):
    def activate_workspace(self, root: Path) -> object: ...

class RuntimeEngine:
    def __init__(
        self,
        store: SessionStore,
        model: ModelClient,
        notify: Callable[[dict[str, object]], None],
        request_approval: Callable[
            [dict[str, object], threading.Event], ApprovalDecision
        ]
        | None = None,
        shell_available: bool = False,
        monotonic: Callable[[], float] = time.monotonic,
        sensitive: SensitiveScanner | None = None,
        mcp_sandbox: bool = True,
        terminalize_cancel: bool = True,
        async_kernel: RuntimeAsyncKernel | None = None,
        resource_registry: ResourceRegistry | None = None,
        events: RuntimeEvents | None = None,
        repository_runtime: RepositoryWorkspaceRuntimePort | None = None,
        runtime_dependency_catalog: RuntimeDependencyCatalog | None = None,
        collaboration: CollaborationApplication | None = None,
        lifecycle_observer: Callable[[LoopLifecycleEvent], None] | None = None,
        hook_lifecycle: HookLifecycle | None = None,
        browser_host: BrowserHost | None = None,
        checkpoint_capture: Callable[[str], object] | None = None,
    ) -> None:
        self.browser_host = browser_host
        self.checkpoint_capture = checkpoint_capture
        self.collaboration = collaboration
        self.store = store
        self.model = model
        self.events = events or RuntimeEvents(notify, store=store)
        self.request_approval = request_approval
        self.shell_available = shell_available
        self.monotonic = monotonic
        self.sensitive = sensitive or default_scanner()
        self.mcp_sandbox = mcp_sandbox
        self.terminalize_cancel = terminalize_cancel
        # Lets the Supervisor stop one background command of this Run for the
        # user. It receives this Run's Shell manager, then None when it closes.
        self.on_shell_manager: Callable[[str, ShellProcessManager | None], None] | None = None
        self.async_kernel = async_kernel
        self.resources = resource_registry or ResourceRegistry()
        self.state_machine = RuntimePhaseTracker()
        self.active_started: float | None = None
        self.repository_runtime = repository_runtime
        self.runtime_dependency_catalog = runtime_dependency_catalog
        self.tool_concurrency_gate = ToolConcurrencyGate()
        self.lifecycle = LoopLifecycle(lifecycle_observer)
        self.hook_lifecycle = hook_lifecycle or HookLifecycle(store, self.resources, self.events, self.sensitive, async_kernel)

    def run(self, run_id: str, cancel: threading.Event) -> None:
        run = self.store.read_run(run_id)
        self._emit_started(run_id, run)
        if self.checkpoint_capture is not None:
            try:
                self.checkpoint_capture(run_id)
            except Exception:
                logger.warning(
                    "checkpoint_capture_failed",
                    extra={"run_id": run_id},
                    exc_info=logger.isEnabledFor(logging.DEBUG),
                )
        repository_context = RunRepositoryContext()
        repository_snapshot = None
        repository_state = None
        repository_capture = None
        if (
            self.repository_runtime is not None
            and not self.store.run_is_projectless(run_id)
        ):
            workspace = self.store.workspace_for_run(run_id)
            repository_state = self.repository_runtime.available_for_run(workspace.path)
            repository_capture = repository_state.capture_for_run()
            repository_snapshot = repository_capture.snapshot
        if (
            repository_state is not None
            and repository_snapshot is not None
            and repository_snapshot.complete
            and repository_snapshot.index is not None
        ):
            try:
                query = RepositoryTaskQueryBuilder().build(
                    str(run.get("userInput") or ""),
                    inventory=repository_snapshot.inventory,
                    index=repository_snapshot.index,
                    facts=self.store.context_projection_facts(run_id),
                    dirty_paths=repository_capture.dirty_paths,
                )
                retrieval = repository_state.application.retrieve(
                    repository_snapshot, query, cancel=cancel
                )
                repository_context = RunRepositoryContext(
                    repository_snapshot_id=(
                        repository_snapshot.persisted_snapshot.snapshot_id
                        if repository_snapshot.persisted_snapshot is not None
                        else None
                    ),
                    inventory=repository_snapshot.inventory,
                    index=repository_snapshot.index,
                    repository_map=repository_snapshot.repository_map,
                    query=query,
                    retrieval=retrieval,
                )
            except Exception:
                logger.warning(
                    "repository_retrieval_unavailable",
                    extra={"run_id": run_id},
                    exc_info=logger.isEnabledFor(logging.DEBUG),
                )
                repository_context = RunRepositoryContext(
                    repository_snapshot_id=(
                        repository_snapshot.persisted_snapshot.snapshot_id
                        if repository_snapshot.persisted_snapshot is not None
                        else None
                    ),
                    inventory=repository_snapshot.inventory,
                    index=repository_snapshot.index,
                    repository_map=repository_snapshot.repository_map,
                )
        progress_repository = self.store.long_task_repository()
        if progress_repository.read(run_id) is not None:
            progress_repository.record_snapshots(
                run_id,
                inventory_snapshot_id=(
                    repository_context.inventory.snapshot_id
                    if repository_context.inventory is not None else None
                ),
                index_snapshot_id=(
                    repository_context.index.snapshot_id
                    if repository_context.index is not None else None
                ),
                safe_point=SafePoint.AFTER_REPOSITORY_GENERATION,
            )
        with run_span(
            run_id,
            str(run["modelId"]),
            run.get("sessionId") if isinstance(run.get("sessionId"), str) else None,
        ) as span:
            try:
                self._run(run_id, cancel, run, repository_context)
            finally:
                try:
                    status = self.store.read_run(run_id).get("status")
                    finish_run(span, status)
                    self.lifecycle.emit(
                        LoopStage.RUN_EXITED, run_id,
                        reason=status if isinstance(status, str) else None,
                    )
                except Exception:
                    logger.debug(
                        "Could not read final run status for telemetry",
                        exc_info=True,
                    )

    def _run(
        self,
        run_id: str,
        cancel: threading.Event,
        run: dict[str, object],
        repository_context: RunRepositoryContext,
    ) -> None:
        extension_snapshot = self.store.read_run_extension_snapshot(run_id)
        run_context = self._run_context(run, extension_snapshot)

        try:
            with RunResources(
                self.store,
                run_id,
                extension_snapshot,
                str(run.get("userInput") or ""),
                async_kernel=self.async_kernel,
                mcp_sandbox=self.mcp_sandbox,
                resource_registry=self.resources,
                supports_images=run_context.model_profile.supports_images,
                supports_custom_tools=(
                    run_context.model_profile.supports_custom_tools
                    and run_context.model_profile.wire_api == "openai_responses"
                ),
                supports_tool_grammar=(
                    run_context.model_profile.supports_tool_grammar
                    and run_context.model_profile.wire_api == "openai_responses"
                ),
                events=self.events,
                runtime_dependency_catalog=self.runtime_dependency_catalog,
                collaboration=self.collaboration,
                browser_host=self.browser_host,
            ) as resources, self._shell_manager_registered(run_id, resources):
                if extension_snapshot.get("hooks"):
                    resources.hooks = HookService(self.store, run_id, resources=self.resources,
                        sensitive=self.sensitive, events=self.events, async_kernel=self.async_kernel,
                        runtime_dependencies=resources.runtime_dependencies,
                        background_submit=self.hook_lifecycle.submit,
                        launch_window=lambda signal: self.tool_concurrency_gate.acquire(
                            ToolConcurrencyPolicy(mode="exclusive", max_concurrency=1), signal))
                self.context_recovery_level = 0
                # Projected input of the view that failed at each level. A
                # fuller view returns only when it is clearly smaller than that.
                self.context_recovery_ceilings: list[int] = []
                self.context_projected_tokens = 0
                self._consecutive_capacity_failures = 0
                while True:
                    try:
                        self._drive(run_context, resources, cancel, repository_context)
                        break
                    except (RuntimeCancelled, SamplingCancelled):
                        if resources.hooks is not None and not CollaborationRepository(self.store.database).child_for_run(run_id):
                            from eidos_runtime.runtime.tool_execution import _DeadlineCancellation
                            try:
                                resources.hooks.dispatch("Interrupt", "interrupt",
                                    _DeadlineCancellation(threading.Event(), time.monotonic() + 3, time.monotonic))
                            except RuntimeCancelled:
                                pass
                        raise
                    except CapacityExceeded as error:
                        self.store.complete_current_step(run_id, "failed", reason="request_capacity")
                        self._consecutive_capacity_failures += 1
                        if self.context_recovery_level < MAX_CONTEXT_RECOVERY_LEVEL:
                            self.context_recovery_level += 1
                            self.context_recovery_ceilings.append(self.context_projected_tokens)
                        elif self.context_recovery_ceilings:
                            self.context_recovery_ceilings[-1] = min(
                                self.context_recovery_ceilings[-1],
                                self.context_projected_tokens,
                            )
                        delay = _recovery_backoff_seconds(
                            self._consecutive_capacity_failures,
                            first_delay=1.0,
                        )
                        logger.warning(
                            "runtime_capacity_recovery_backoff run_id=%s level=%d consecutive=%d delay_s=%.1f reason=%s",
                            run_id,
                            self.context_recovery_level,
                            self._consecutive_capacity_failures,
                            delay,
                            error.reason,
                        )
                        run_context = run_context.model_copy(update={"model_context": ({
                            "type": "context", "sectionId": "runtime-feedback", "content": (
                                "The last request could not be processed (" + error.reason + "). "
                                "No tool from that response was executed. Continue with a smaller request, "
                                "read saved output by page, or use another approach. Do not repeat uncertain side effects."
                            ),
                        },)})
                        if cancel.wait(delay):
                            raise RuntimeCancelled
        except (PlanningSuspended, AgentSuspended):
            self.events.deliver_pending()
            return
        except HookStopRequested:
            self._fail(run_id, "HOOK_REQUESTED_STOP", termination=RunTermination(stage="runtime", reason="hook_requested_stop"))
        except RunResourceError as error:
            self._fail(run_id, str(error))
        except (RuntimeCancelled, SamplingCancelled):
            if extension_snapshot.get("hooks") and not CollaborationRepository(self.store.database).child_for_run(run_id):
                from eidos_runtime.runtime.tool_execution import _DeadlineCancellation
                try:
                    HookService(self.store, run_id, resources=self.resources, sensitive=self.sensitive,
                        events=self.events, async_kernel=self.async_kernel).dispatch("Interrupt", "interrupt",
                            _DeadlineCancellation(threading.Event(), time.monotonic() + 3, time.monotonic))
                except RuntimeCancelled:
                    pass
            if self.terminalize_cancel:
                self._cancel(run_id)
            else:
                raise RuntimeCancelled from None
        except InvalidRunStateError:
            logger.exception("Unexpected runtime state conflict")
            current = self.store.read_run(run_id)
            if current["status"] == "canceled":
                self._cancel(run_id)
            elif current["status"] != "interrupted":
                self._fail(run_id, "RUNTIME_STATE_CONFLICT")
        except (ToolInfrastructureError, ShellSessionFinalizationError):
            logger.exception("Tool infrastructure failed")
            current = self.store.read_run(run_id)
            if current["status"] in {
                "running",
                "waiting_approval",
                "waiting_input", "waiting_agents",
                "finalizing",
            }:
                self._fail(run_id, "TOOL_INFRASTRUCTURE_FAILURE")
        finally:
            mutation = self._pause_effective_time(run_id)
            if mutation is not None:
                self.events.publish(mutation, run=mutation.value)

    def _drive(
        self,
        run: RunContext,
        resources: RunResources,
        cancel: threading.Event,
        repository_context: RunRepositoryContext,
    ) -> None:
        decisions = LoopDecisionEngine()
        from eidos_runtime.persistence.goals import GoalRepository
        goals = GoalRepository(self.store.database)
        goals.attach(run.run_id)
        guard = LoopGuard.from_signatures(
            self.store.recent_progress_signatures(run.run_id)
        )
        context_builder = ContextBuilder(self.store)
        from eidos_runtime.application.context import ContextApplication

        context_application = ContextApplication(
            snapshots=self.store.context_snapshot_repository()
        )
        compactor = ContextCompactor(self.store, self.model, on_recorded=self.events.deliver_pending)
        context_management = ContextManagementRepository(self.store.database)
        step_factory = StepContextFactory(self.store)
        rule_resolver = ProjectRuleResolver()
        projectless = self.store.session_is_projectless(run.session_id)
        sampling = SamplingRuntime(self.store, self.model, self.events, self.sensitive)
        provider_recovery_states: set[tuple[object, ...]] = set()
        estimated_pressure_states: set[tuple[object, ...]] = set()
        pending_compaction_baseline: int | None = None
        pending_provider_recovery = False
        pending_projection_marker: tuple[object, ...] | None = None
        automatic_compaction_states: set[tuple[object, ...]] = set()
        # After a committed summary, early compaction waits for one working set
        # of growth. A summary that cannot reach the trigger would otherwise
        # request another one on every step.
        seen_compaction_count: int | None = None
        compaction_floor: int | None = None
        finalizer = RunFinalizer(
            self.store,
            self.model,
            self.events,
            self.sensitive,
            self.state_machine,
            resource_registry=self.resources,
            before_finalize=resources.shell_process_manager.cleanup,
        )
        approval = ApprovalCoordinator(
            self.store,
            self.request_approval,
            self.events,
            self.state_machine,
            self._pause_effective_time,
            self._resume_effective_time,
            lambda _run_id, _cancel: None,
            self._check_cancel,
            requeue=False,
            reviewer=self.model,
            hook_policy=resources.hooks.permission_request if resources.hooks else None,
        )

        if resources.hooks is not None:
            def execute_hook_mcp(binding: HookBinding, invocation_id: str,
                                 arguments: dict[str, JsonValue], signal: threading.Event) -> dict[str, JsonValue]:
                from eidos_runtime.model.client import ModelToolCall
                from eidos_runtime.runtime.hook_mcp import HookMcpUnavailable
                if resources.mcp is None or resources.dispatcher is None:
                    raise HookMcpUnavailable
                name = resources.mcp.hook_tool_name(binding.definition.mcp_server, binding.definition.mcp_tool)
                if name is None:
                    raise HookMcpUnavailable
                dispatcher = resources.dispatcher
                call = ModelToolCall("hook:" + invocation_id, name, dict(arguments))
                plan = dispatcher.plan(call)
                mutation = self.store.create_tool_item_committed(run.run_id,
                    int(self.store.read_run(run.run_id)["modelStepCount"]), 0,
                    call.provider_call_id, name, json.dumps(arguments, ensure_ascii=False),
                    provenance=dispatcher.provenance(name))
                self.events.publish(mutation, item=mutation.value)
                tools = ToolCallRuntime(self.store, dispatcher, approval, self.events, self.sensitive, self.state_machine,
                    shell_available=self.shell_available, base_permissions=resources.hooks.base,
                    async_kernel=self.async_kernel, resource_registry=self.resources, concurrency=self.tool_concurrency_gate)
                result = tools.controller.execute(run_id=run.run_id, item=mutation.value, call=call, plan=plan,
                    cancel=signal, deadline=time.monotonic() + binding.definition.timeout_seconds).result
                return TypeAdapter(dict[str, JsonValue]).validate_python(result)

            resources.hooks.mcp_execute = execute_hook_mcp
        source = self.hook_lifecycle.enter_run(run.run_id)
        if resources.hooks is not None:
            resources.hooks.start(source, self.hook_lifecycle.key, cancel)

        agent_wait = self.collaboration.repository.wait_record(run.run_id) if self.collaboration else None
        if agent_wait is not None and agent_wait.item_id is not None:
            saved_item = self.store.read_item(agent_wait.item_id)
            if saved_item["toolCall"]["status"] != "running":
                self.collaboration.repository.clear_wait(run.run_id)
                agent_wait = None
        input_request = PlanningRepository(self.store.database).unfinished(run.run_id)
        from eidos_runtime.persistence.teams import TeamRepository
        team_proposal = TeamRepository(self.store.database).unfinished_proposal(run.run_id)
        if input_request is not None or team_proposal is not None or (agent_wait is not None and agent_wait.item_id is not None) or self.store.read_run(run.run_id)["status"] == "waiting_approval":
            pending = input_request or team_proposal or agent_wait or self.store.typed_runtime_repository().read_pending_approval(run.run_id)
            if pending is None or resources.dispatcher is None:
                raise InvalidRunStateError("pending approval is unavailable")
            item = self.store.read_item(pending.item_id)
            tool = item["toolCall"]
            from eidos_runtime.model.client import ModelToolCall, CustomToolPayload

            value = json.loads(tool["argumentsJson"])
            call = ModelToolCall(tool["providerCallId"], tool["toolName"],
                CustomToolPayload(input=value["input"]) if tool["payloadKind"] == "custom" else value)
            # Recovery only needs the frozen tool contract and Run permissions.
            # The request snapshot can already have been revoked and collected.
            tool_snapshot = self.store.read_step_tool_snapshot(
                run.run_id, int(tool["modelStepIndex"])
            )
            expected = tool_snapshot["specHashes"].get(call.name)
            plan = resources.dispatcher.plan_pending_approval(call, expected or "missing")
            if plan.descriptor is None:
                raise InvalidRunStateError("pending approval tool contract changed")
            tools = ToolCallRuntime(
                self.store, resources.dispatcher, approval, self.events, self.sensitive,
                self.state_machine, shell_available=self.shell_available,
                base_permissions=BasePermissionProfile.model_validate_json(
                    run.resolution_snapshot.permission_profile_json
                ),
                async_kernel=self.async_kernel, resource_registry=self.resources,
                concurrency=self.tool_concurrency_gate,
                skill_access=resources.skill_access, runtime_dependencies=resources.runtime_dependencies,
                shell_process_manager=resources.shell_process_manager,
                collaboration=self.collaboration,
                hooks=resources.hooks,
                workspace_refresh=(
                    resources.tool_executor.refresh_workspace_index
                    if resources.tool_executor is not None else None
                ),
            )
            tools.controller.execute(
                run_id=run.run_id, item=item, call=call, plan=plan,
                cancel=cancel, deadline=None,
            )
            if self.store.read_run(run.run_id)["status"] == "waiting_approval":
                raise InvalidRunStateError("pending action could not be restored")
            self.store.complete_current_step(run.run_id, "completed")

        if self.collaboration:
            self.collaboration.repository.clear_wait(run.run_id)

        consecutive_recoveries = 0
        while True:
            self._check_cancel(run.run_id, cancel)
            if resources.hooks is not None:
                resources.hooks.flush(cancel)
            self._pause_effective_time(run.run_id)
            # A recovered request still uses its original input. Leave steering
            # unread until that request finishes and the next normal Step begins.
            injected = () if self.store.has_recovered_model_retry(run.run_id) else self.store.consume_pending_input_facts(run.run_id)
            # Record commands that exited while the model worked, so this Step
            # carries their results.
            self._sync_background(run.run_id, resources)
            if injected:
                goals.invalidate_candidate(run.run_id)
            if resources.hooks is not None and not CollaborationRepository(self.store.database).child_for_run(run.run_id):
                for item_id, content in injected:
                    submitted = resources.hooks.dispatch("UserPromptSubmit", "prompt:" + item_id, cancel, fields={"prompt": content})
                    if submitted.deny or submitted.stop:
                        raise HookStopRequested
            resources.refresh(tuple(content for _item_id, content in injected))
            dispatcher = resources.dispatcher
            if dispatcher is None:
                raise RuntimeError("run resources are not started")
            snapshot = dispatcher.snapshot(self.store.activated_tools(run.run_id))
            tool_definitions = tuple(
                dispatcher.model_definitions(snapshot.activated_names)
            )
            workspace = self.store.workspace_for_run(run.run_id)
            effective_cwd = self.store.effective_cwd_for_run(
                run.run_id, workspace_root=workspace.path
            )
            rule_snapshot = (
                RuleResolutionSnapshot.create(
                    workspace_root=str(workspace.path),
                    cwd=str(effective_cwd),
                    budget_bytes=0,
                    used_bytes=0,
                    rules=(),
                    shadowed=(),
                    warnings=(),
                )
                if projectless
                else rule_resolver.resolve(
                    workspace.path,
                    effective_cwd,
                    RulePathRepository(self.store.database).touched_paths(run.run_id),
                )
            )
            step_policy = _build_step_policy(
                run.resolution_snapshot.permission_profile_json,
                run.resolution_snapshot.sandbox_policy_json,
                run.resolution_snapshot.workspace_identity.path,
                snapshot.available_names,
            )
            agent_baseline = self.collaboration.repository.state(run.run_id) if self.collaboration else None
            def build_current_context(recovery_level: int | None = None) -> ContextBuild:
                if resources.hooks is not None:
                    resources.hooks.projected_frontier = resources.hooks.repository.frontier(run.run_id)
                return context_builder.build(
                    run.run_id, tool_definitions=tool_definitions,
                    retained_context=resources.retained_context,
                    selected_skill_context=resources.selected_skill_context,
                    extra_context=run.model_context, rule_resolution_snapshot=rule_snapshot,
                    step_policy=step_policy,
                    repository_context=None if projectless else repository_context,
                    projectless=projectless,
                    recovery_level=(
                        self.context_recovery_level if recovery_level is None else recovery_level
                    ),
                    callable_tool_names=frozenset((
                        *snapshot.available_names, *snapshot.deferred_names,
                        *(tool.name for tool in tool_definitions),
                    )),
                )

            built = build_current_context()
            if self.context_recovery_level:
                # Capacity recovery is a state of the context, not of the Run.
                # Return one level once the fuller view fits and is a quarter
                # smaller than the view that failed there; the margin keeps a
                # request the Provider rejected from being sent again unchanged.
                relaxed = build_current_context(self.context_recovery_level - 1)
                if (
                    relaxed.budget.fits
                    and relaxed.budget.projected_input_tokens * 4
                    <= self.context_recovery_ceilings[-1] * 3
                ):
                    self.context_recovery_level -= 1
                    self.context_recovery_ceilings.pop()
                    built = relaxed
            self.context_projected_tokens = built.budget.projected_input_tokens
            thresholds = context_thresholds(built.budget.usable_input_budget)
            # Over-budget compaction keeps half a working set of the newest
            # responses; a later round takes them too if that is not enough.
            pressure_working_set = thresholds.working_set_tokens // 2
            if seen_compaction_count is None:
                seen_compaction_count = built.facts.compaction_count
            elif built.facts.compaction_count != seen_compaction_count:
                seen_compaction_count = built.facts.compaction_count
                compaction_floor = built.budget.projected_input_tokens

            def measure_current_projection() -> int:
                current = build_current_context()
                retrieval = repository_context.retrieval
                plan = context_application.planner.capture(
                    model_profile=self.store.read_model_profile(run.run_id), rule_snapshot=rule_snapshot,
                    model_context=current.model_context, instructions=current.instructions.system_text,
                    tool_definitions=tool_definitions, token_budget=current.budget,
                    inventory_snapshot_id=repository_context.inventory.snapshot_id if repository_context.inventory else None,
                    index_snapshot_id=repository_context.index.snapshot_id if repository_context.index else None,
                    repository_map_snapshot_id=repository_context.repository_map.snapshot_id if repository_context.repository_map else None,
                    retrieval_snapshot_id=retrieval.snapshot_id if retrieval else None,
                    selected_evidence=tuple(evidence for result in retrieval.results for evidence in result.evidence) if retrieval else (),
                )
                context_application.publish_projection(run.run_id, plan, retrieval)
                return current.budget.projected_input_tokens

            def compact_context(phase: str, trigger: str, *, keep_recent_items: int = 0, request_id: str | None = None,
                                protect_recent_tokens: int | None = None):
                hook_trigger = "manual" if trigger == "manual" else "auto"
                hook_key = "compact:" + (request_id or str(built.facts.compaction_count))
                if resources.hooks is not None:
                    before = resources.hooks.dispatch("PreCompact", hook_key + ":pre", cancel,
                        names=(hook_trigger,), fields={"trigger": hook_trigger})
                    if before.stop:
                        raise HookStopRequested
                compacted = compactor.compact(
                    run.run_id, phase, trigger=trigger, cancel=cancel,
                    keep_recent_items=keep_recent_items, request_id=request_id,
                    recent_token_budget=thresholds.working_set_tokens if keep_recent_items else None,
                    protect_recent_tokens=None if keep_recent_items else protect_recent_tokens,
                    before_tokens=built.budget.projected_input_tokens,
                    measure=measure_current_projection,
                )
                if resources.hooks is not None and compacted is not None:
                    after = resources.hooks.dispatch("PostCompact", hook_key + ":post", cancel,
                        names=(hook_trigger,), fields={"trigger": hook_trigger})
                    if after.stop:
                        raise HookStopRequested
                    if not CollaborationRepository(self.store.database).child_for_run(run.run_id):
                        restarted = resources.hooks.dispatch("SessionStart", hook_key + ":start", cancel,
                            names=("compact",), fields={"source": "compact"})
                        if restarted.stop:
                            raise HookStopRequested
                return compacted

            manual = context_management.pending(run.run_id)
            if manual is not None and not built.facts.pending_approval_ids:
                try:
                    # A requested compaction still keeps one working set verbatim.
                    compact_context("mid_turn", "manual", request_id=manual.request_id,
                                    protect_recent_tokens=thresholds.working_set_tokens)
                except ContextCompactionError:
                    if cancel.is_set():
                        raise RuntimeCancelled
                else:
                    continue
            if pending_compaction_baseline is not None:
                if built.budget.projected_input_tokens >= pending_compaction_baseline:
                    if pending_provider_recovery:
                        raise CapacityExceeded("context_window_capacity")
                    if built.budget.projection_is_estimated:
                        estimated_pressure_states.add(_context_state(built))
                    else:
                        raise CapacityExceeded("context_window_capacity")
                pending_compaction_baseline = None
                pending_provider_recovery = False
            if pending_projection_marker is not None:
                if _projection_state(built) == pending_projection_marker:
                    raise ContextLimitExceeded("internal_projection_limit")
                pending_projection_marker = None
            if built.facts.candidate_overflow and not self.context_recovery_level:
                pending_projection_marker = _projection_state(built)
                phase = (
                    "mid_turn"
                    if int(self.store.read_run(run.run_id)["modelStepCount"])
                    else "pre_turn"
                )
                try:
                    self.lifecycle.emit(
                        LoopStage.BEFORE_COMPACT, run.run_id,
                        reason="projection_overflow",
                    )
                    compact_context(phase, "projection_limit", protect_recent_tokens=pressure_working_set)
                except ContextCompactionError as error:
                    raise ContextLimitExceeded(
                        "internal_projection_limit"
                    ) from error
                continue
            context_state = _context_state(built)
            # Compact while one working set of the usable input budget is still
            # free, so the recent evidence survives verbatim. Compare unrounded
            # tokens. A failed early attempt never blocks a request that fits.
            if (
                built.budget.fits
                and built.budget.projected_input_tokens >= thresholds.compaction_trigger_tokens
                and (
                    compaction_floor is None
                    or built.budget.projected_input_tokens
                    >= compaction_floor + thresholds.working_set_tokens
                )
                and not built.facts.pending_approval_ids
                and context_state not in automatic_compaction_states
            ):
                automatic_compaction_states.add(context_state)
                try:
                    self.lifecycle.emit(
                        LoopStage.BEFORE_COMPACT, run.run_id,
                        reason="context_window_threshold",
                    )
                    compact_context(
                        "mid_turn", "window_pressure",
                        keep_recent_items=AUTO_COMPACTION_KEEP_ITEMS,
                    )
                except ContextCompactionError as error:
                    # Preserve the original facts and continue within the real
                    # window budget. Do not repeatedly compact the same state.
                    logger.warning("Automatic context compaction skipped run_id=%s reason=%s", run.run_id, str(error))
                else:
                    continue
            decision_budget = (
                built.budget.model_copy(update={"fits": True})
                if context_state in estimated_pressure_states
                else built.budget
            )
            context_decision = decisions.decide(
                context_budget=decision_budget,
                compaction_count=built.facts.compaction_count,
                pending_user_input=self.store.has_pending_input(run.run_id),
                cancelled=cancel.is_set(),
            )
            if context_decision.action == LoopAction.CANCEL:
                raise RuntimeCancelled
            if context_decision.action == LoopAction.COMPACT and not self.context_recovery_level:
                pending_compaction_baseline = built.budget.projected_input_tokens
                pending_provider_recovery = False
                phase = (
                    "mid_turn"
                    if int(self.store.read_run(run.run_id)["modelStepCount"])
                    else "pre_turn"
                )
                try:
                    self.lifecycle.emit(
                        LoopStage.BEFORE_COMPACT, run.run_id,
                        reason="context_over_budget",
                    )
                    compact_context(phase, "window_pressure", protect_recent_tokens=pressure_working_set)
                except ContextLimitExceeded:
                    raise
                except ContextCompactionError:
                    if built.budget.projection_is_estimated:
                        pending_compaction_baseline = None
                        estimated_pressure_states.add(context_state)
                        continue
                    raise CapacityExceeded("context_window_capacity")
                continue
            step = step_factory.create(
                run,
                resources,
                model_context=built.model_context,
                instructions=built.instructions,
                tool_snapshot=snapshot,
                rule_resolution_snapshot=rule_snapshot,
                context_budget=built.budget,
                workspace_version=built.facts.workspace_version,
                new_user_input_ids=tuple(item_id for item_id, _content in injected),
            )
            goals.bind_sample(run.run_id, built.goal_sample)
            try:
                recovered_snapshot = self.store.read_running_context_snapshot(run.run_id)
                if recovered_snapshot is None:
                    self._capture_model_attempt_context(
                        context_application, step, rule_snapshot, repository_context,
                    )
                elif recovered_snapshot.tool_definitions != step.tool_definitions:
                    self._fail(run.run_id, "MODEL_REQUEST_FAILED")
                    return
            except MemoryRejected:
                self.store.complete_current_model_attempt(run.run_id, "failed", error_code="memory_snapshot_revoked")
                self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                continue

            tools = ToolCallRuntime(
                self.store,
                dispatcher,
                approval,
                self.events,
                self.sensitive,
                self.state_machine,
                shell_available=self.shell_available,
                base_permissions=BasePermissionProfile.model_validate_json(
                    step.resolution_snapshot.permission_profile_json
                ),
                async_kernel=self.async_kernel,
                resource_registry=self.resources,
                concurrency=self.tool_concurrency_gate,
                skill_access=resources.skill_access,
                runtime_dependencies=resources.runtime_dependencies,
                shell_process_manager=resources.shell_process_manager,
                collaboration=self.collaboration,
                hooks=resources.hooks,
                workspace_refresh=(
                    resources.tool_executor.refresh_workspace_index
                    if resources.tool_executor is not None else None
                ),
            )
            self._resume_effective_time()

            context_recovered = False
            keep_runtime_feedback = False
            while True:
                try:
                    self._pause_at(run.run_id, SafePoint.BEFORE_MODEL, cancel)
                    self.lifecycle.emit(
                        LoopStage.BEFORE_MODEL, run.run_id,
                        step_id=step.step_id,
                        model_attempt_id=step.model_attempt_id,
                    )
                    sampled = sampling.sample(step, cancel)
                    self._pause_at(run.run_id, SafePoint.AFTER_MODEL, cancel)
                    self.lifecycle.emit(
                        LoopStage.AFTER_MODEL, run.run_id,
                        step_id=step.step_id,
                        model_attempt_id=step.model_attempt_id,
                        tool_count=len(sampled.tool_calls),
                    )
                except SamplingMemoryRevoked:
                    self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                    context_recovered = True
                    break
                except SamplingCancelled:
                    raise
                except SensitiveScanError:
                    self.store.complete_current_step(
                        run.run_id, "failed", reason="sensitive_scan_failed"
                    )
                    self._fail(run.run_id, "SENSITIVE_SCAN_FAILED")
                    return
                except SamplingContextExceeded:
                    self.store.complete_current_step(
                        run.run_id,
                        "failed",
                        reason="provider_context_exceeded",
                    )
                    recovery_state = _context_state(built)
                    if recovery_state in provider_recovery_states:
                        raise CapacityExceeded("context_window_capacity")
                    provider_recovery_states.add(recovery_state)
                    phase = (
                        "mid_turn"
                        if int(self.store.read_run(run.run_id)["modelStepCount"])
                        else "pre_turn"
                    )
                    try:
                        self.lifecycle.emit(
                            LoopStage.BEFORE_COMPACT, run.run_id,
                            step_id=step.step_id,
                            reason="provider_context_exceeded",
                        )
                        compacted = compact_context(phase, "provider_limit",
                                                    protect_recent_tokens=pressure_working_set)
                    except ContextCompactionError:
                        raise CapacityExceeded("context_window_capacity")
                    if compacted is None:
                        raise CapacityExceeded("context_window_capacity")
                    context_recovered = True
                    pending_compaction_baseline = built.budget.projected_input_tokens
                    pending_provider_recovery = True
                    break
                except SamplingError as error:
                    if isinstance(error, SamplingCapacityExceeded):
                        self.store.complete_current_step(run.run_id, "failed", reason="request_capacity")
                        keep_runtime_feedback = True
                        run = run.model_copy(update={"model_context": ({
                            "type": "context", "sectionId": "runtime-feedback", "content": (
                                "The previous response exceeded a request resource budget. No tool from that "
                                "response was executed. Continue with shorter replies and smaller tool calls; "
                                "split large writes and read existing results by page."
                            ),
                        },)})
                        consecutive_recoveries += 1
                        self._wait_recovery_backoff(
                            run.run_id, "request_capacity", consecutive_recoveries, cancel
                        )
                        context_recovered = True
                        break
                    if (
                        isinstance(error, SamplingRetryableError)
                        and error.retry_decision is not None
                        and error.retry_decision.retry
                    ):
                        try:
                            frozen = self.store.context_snapshot_repository().read_for_model_attempt(step.model_attempt_id)
                        except MemoryRejected:
                            self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                            context_recovered = True
                            break
                        if frozen is not None:
                            self._check_cancel(run.run_id, cancel)
                            delay = max(0, ((error.retry_decision.next_retry_at or 0) - time.time_ns() // 1_000_000) / 1000)
                            if cancel.wait(delay):
                                raise RuntimeCancelled
                            self._check_cancel(run.run_id, cancel)
                            if time.time_ns() // 1_000_000 >= (error.retry_decision.deadline_at or 2**53 - 1):
                                self._handle_sampling_failure(run.run_id, error, step=step)
                                return
                            try:
                                attempt_id = self.store.start_retry_model_attempt(
                                    run.run_id,
                                    context_snapshot_id=frozen.snapshot_id,
                                )
                            except InvalidRunStateError:
                                self._check_cancel(run.run_id, cancel)
                                if error.retry_decision.deadline_at is not None and time.time_ns() // 1_000_000 >= error.retry_decision.deadline_at:
                                    self._handle_sampling_failure(run.run_id, error, step=step)
                                    return
                                raise
                            step = step.model_copy(update={"model_attempt_id": attempt_id})
                            self.events.deliver_pending()
                            continue
                    repair_code = _sampling_protocol_repair_code(error)
                    if repair_code is not None:
                        self._check_cancel(run.run_id, cancel)
                        protocol_errors = self.store.record_protocol_error(
                            run.run_id
                        )
                        if decisions.protocol_repair(error_count=protocol_errors):
                            attempt_id = self.store.start_retry_model_attempt(
                                run.run_id
                            )
                            step = _protocol_repair_step(
                                step,
                                attempt_id=attempt_id,
                                code=repair_code,
                            )
                            try:
                                self._capture_model_attempt_context(
                                    context_application,
                                    step,
                                    rule_snapshot,
                                    repository_context,
                                )
                            except MemoryRejected:
                                self.store.complete_current_model_attempt(run.run_id, "failed", error_code="memory_snapshot_revoked")
                                self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                                context_recovered = True
                                break
                            continue
                    if str(error) == "length":
                        # The output limit says nothing about the input window.
                        # Keep the whole context and ask for a shorter response;
                        # shrinking the history would only remove the evidence
                        # the next attempt needs.
                        self.store.complete_current_step(run.run_id, "failed", reason="request_capacity")
                        keep_runtime_feedback = True
                        run = run.model_copy(update={"model_context": ({
                            "type": "context", "sectionId": "runtime-feedback", "content": (
                                "The previous response reached the model output limit again "
                                "(model_output_capacity) and was discarded. No tool from that response "
                                "was executed; the conversation and earlier results are unchanged. "
                                "Reply with a shorter response: split a large write into several "
                                "smaller tool calls and a long answer into parts."
                            ),
                        },)})
                        consecutive_recoveries += 1
                        self._wait_recovery_backoff(
                            run.run_id,
                            "length",
                            consecutive_recoveries,
                            cancel,
                            first_delay=1.0,
                        )
                        context_recovered = True
                        break
                    # A failure that lands after the user canceled, such as the
                    # recovery deadline of a hung request, must not replace it.
                    self._check_cancel(run.run_id, cancel)
                    self._handle_sampling_failure(run.run_id, error, step=step)
                    return

                validation = tools.validate(step, sampled)
                if validation.status == "validation_failed":
                    reason = validation.error_code or "invalid_response"
                    protocol_errors = self.store.record_protocol_error(run.run_id)
                    should_retry = decisions.protocol_repair(error_count=protocol_errors)
                    sampling.complete_attempt(
                        step,
                        sampled,
                        status="failed",
                        error_code=reason,
                        protocol_diagnostic=validation.protocol_diagnostic,
                        retry=should_retry,
                        retry_reason=(
                            "protocol_repair"
                            if should_retry
                            else "protocol_repair_exhausted"
                        ),
                    )
                    if should_retry:
                        attempt_id = self.store.start_retry_model_attempt(run.run_id)
                        step = _protocol_repair_step(
                            step,
                            attempt_id=attempt_id,
                            code=reason,
                            diagnostic=validation.protocol_diagnostic,
                        )
                        try:
                            self._capture_model_attempt_context(
                                context_application,
                                step,
                                rule_snapshot,
                                repository_context,
                            )
                        except MemoryRejected:
                            self.store.complete_current_model_attempt(run.run_id, "failed", error_code="memory_snapshot_revoked")
                            self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                            context_recovered = True
                            break
                        continue
                    self.store.complete_current_step(
                        run.run_id, "failed", reason=reason
                    )
                    diagnostic = validation.protocol_diagnostic
                    run = run.model_copy(update={"model_context": ({
                        "type": "context", "sectionId": "runtime-feedback", "content": (
                            undeclared_tool_feedback(diagnostic.tool_name)
                            if reason == "invalid_tool_call"
                            and diagnostic is not None
                            and diagnostic.tool_declared is False
                            else
                            "The last tool call was rejected (" + reason + "). No tool in that response was executed. "
                            "Correct the arguments, split the request, or choose another available tool."
                        ),
                    },)})
                    # The next step must see why this one was rejected; without
                    # it the model receives the same context and repeats itself.
                    keep_runtime_feedback = True
                    consecutive_recoveries += 1
                    self._wait_recovery_backoff(
                        run.run_id, reason, consecutive_recoveries, cancel
                    )
                    context_recovered = True
                    break

                if validation.status == "no_tools" and not sampled.text:
                    protocol_errors = self.store.record_protocol_error(run.run_id)
                    empty_reason = guard.observe_empty_response(True)
                    should_retry = decisions.protocol_repair(
                        error_count=protocol_errors, guard_reason=empty_reason
                    )
                    sampling.complete_attempt(
                        step,
                        sampled,
                        status="failed",
                        error_code="empty_response",
                        retry=should_retry,
                        retry_reason=(
                            "empty_response_repair"
                            if should_retry
                            else "empty_response_exhausted"
                        ),
                    )
                    if should_retry:
                        attempt_id = self.store.start_retry_model_attempt(run.run_id)
                        step = _protocol_repair_step(
                            step, attempt_id=attempt_id, code="empty_response"
                        )
                        try:
                            self._capture_model_attempt_context(
                                context_application,
                                step,
                                rule_snapshot,
                                repository_context,
                            )
                        except MemoryRejected:
                            self.store.complete_current_model_attempt(run.run_id, "failed", error_code="memory_snapshot_revoked")
                            self.store.complete_current_step(run.run_id, "failed", reason="memory_snapshot_revoked")
                            context_recovered = True
                            break
                        continue
                    reason = empty_reason or "empty_response"
                    self.store.complete_current_step(
                        run.run_id, "failed", reason=reason
                    )
                    if empty_reason is not None:
                        finalizer.finalize(
                            run.run_id,
                            built.model_context,
                            empty_reason,
                            cancel,
                            instructions=built.instructions,
                        )
                    else:
                        self._fail(run.run_id, "MODEL_PROTOCOL_ERROR", termination=RunTermination(
                            stage="model", reason="empty_response",
                            step_id=step.step_id,
                        ))
                    return

                guard.observe_empty_response(False)
                self.store.clear_protocol_errors(run.run_id)
                self._consecutive_capacity_failures = 0
                sampled = sampling.accept_validated_response(
                    step, sampled, validation, cancel
                )
                if self.collaboration is not None:
                    self.collaboration.repository.record_model_delivery(run.run_id, step.model_attempt_id)
                from eidos_runtime.persistence.teams import TeamRepository
                TeamRepository(self.store.database).record_model_delivery(run.run_id, step.model_attempt_id)
                self.events.publish(BackgroundTaskRepository(self.store.database).record_model_delivery(
                    run.run_id, step.model_attempt_id))
                break

            if context_recovered:
                if not keep_runtime_feedback:
                    run = run.model_copy(update={"model_context": ()})
                continue

            pending_user_input = self.store.has_pending_input(run.run_id)
            sampled = sampled.model_copy(update={
                "needs_follow_up": (
                    sampled.needs_follow_up or pending_user_input
                ),
            })
            decision = decisions.decide(
                sampling=sampled,
                tool_batch=validation,
                pending_user_input=pending_user_input,
                cancelled=cancel.is_set(),
            )
            sample_action = self._settle_sample_boundary(
                run.run_id, decision, sampled, validation, built, resources,
                finalizer, cancel, agent_baseline=agent_baseline,
            )
            if sample_action == SampleBoundaryAction.REBUILD_CONTEXT:
                run = run.model_copy(update={"model_context": ()})
                continue
            if sample_action == SampleBoundaryAction.RETURN:
                return

            permission_frontier = self.store.run_permission_grants(run.run_id).model_dump(mode="json")
            poll_call = validation.tool_calls[0] if len(validation.tool_calls) == 1 else None
            managed_poll = bool(
                poll_call is not None
                and (
                    (
                        poll_call.name == "write_stdin"
                        and poll_call.arguments.get("chars", "") == ""
                        and resources.shell_process_manager.is_running(
                            str(poll_call.arguments.get("sessionId", ""))
                        )
                    )
                    or (
                        poll_call.name == "search_text_wait"
                        and resources.tool_executor is not None
                        and resources.tool_executor.has_search_session(
                            str(poll_call.arguments.get("sessionId", ""))
                        )
                    )
                )
                and (poll_validation := dispatcher.validate_execution(
                    poll_call,
                    dispatcher.plan(
                        poll_call,
                        step.tool_snapshot.binding(poll_call.name) or "missing",
                    ),
                )) is not None
                and poll_validation.valid
            )
            repeated = None if managed_poll else guard.observe_tool_calls(
                validation.tool_calls,
                step.workspace_version,
                step.reconciliation_epoch,
                context_fact_frontier_hash=canonical_sha256([context_fact_frontier_hash(built.facts), permission_frontier, built.agent_message_ids, built.background_task_ids]),
                active_error_fingerprints=built.facts.active_error_fingerprints,
            )
            if repeated == "recover_repeated_tool_call":
                recovery_state = guard.mark_recovery_attempted()
                recovery_signature = guard.make_signature(
                    workspace_version=step.workspace_version,
                    diff_hash=built.facts.last_diff_hash,
                    successful_tool_result_hashes=(),
                    context_fact_ids=(),
                    error_fingerprints=built.facts.active_error_fingerprints,
                    reconciliation_epoch=step.reconciliation_epoch,
                    reconciliation_required=built.facts.reconciliation_required,
                    new_user_input_ids=step.new_user_input_ids,
                    tool_call_fingerprint=tool_call_fingerprint(
                        validation.tool_calls
                    ),
                    loop_state_fingerprint=recovery_state,
                    recovery_state_fingerprint=recovery_state,
                )
                self.store.complete_current_step(
                    run.run_id,
                    "completed",
                    reason="repeated_tool_call_recovery",
                    progress_signature=recovery_signature,
                )
                run = run.model_copy(update={
                    "model_context": (_loop_recovery_context("duplicate_tool_state"),)
                })
                continue
            if repeated is not None:
                self.store.complete_current_step(run.run_id, "completed", reason="tool_recovery")
                consecutive_recoveries += 1
                self._wait_recovery_backoff(
                    run.run_id, "repeated_tool_call", consecutive_recoveries, cancel
                )
                run = run.model_copy(update={"model_context": (_loop_recovery_context(
                    "Repeated tools did not advance the task. Skip this unsuccessful route and choose another tool or method."
                ),)})
                continue
            self._pause_at(run.run_id, SafePoint.BEFORE_TOOL, cancel)
            self.lifecycle.emit(
                LoopStage.BEFORE_TOOL_BATCH, run.run_id,
                step_id=step.step_id, tool_count=len(validation.tool_calls),
            )
            outcome = tools.execute(step, validation.tool_calls, cancel)
            self.lifecycle.emit(
                LoopStage.AFTER_TOOL_BATCH, run.run_id,
                step_id=step.step_id, tool_count=len(validation.tool_calls),
                reason=outcome.status,
            )
            if any(call.name == "write_plan" and call.arguments.get("readyForReview") is True for call in validation.tool_calls):
                plans = PlanningRepository(self.store.database).list_plans(run.session_id)
                ready = next((p for p in plans if p.run_id == run.run_id and p.status == "review"), None)
                if ready is not None and outcome.status == "completed" and not outcome.error_fingerprints:
                    if self.collaboration and self.collaboration.repository.state(run.run_id) != agent_baseline:
                        self.store.complete_current_step(run.run_id, "completed")
                        run = run.model_copy(update={"model_context": ()})
                        continue
                    if self._sync_background(run.run_id, resources):
                        # Let background commands finish before the plan ends
                        # this Run. An earlier wake (input, a child) must not
                        # clean up a command that still runs: sample again.
                        self._await_background(run.run_id, resources, cancel)
                        if (self._sync_background(run.run_id, resources)
                                or BackgroundTaskRepository(self.store.database).has_undelivered(run.run_id)):
                            self.store.complete_current_step(run.run_id, "completed")
                            run = run.model_copy(update={"model_context": ()})
                            continue
                    resources.shell_process_manager.cleanup(close=False)
                    self.store.complete_current_step(run.run_id, "completed")
                    assistant = self.store.create_assistant_item(run.run_id, step.step_index)
                    plan_message = t("计划已保存：{title}。请审阅计划，确认或修改后再执行。", title=ready.title)
                    self.store.append_item_content(str(assistant["id"]), plan_message)
                    if resources.hooks is not None:
                        checked = resources.hooks.before_completion(str(assistant["id"]), plan_message, cancel)
                        if checked.stop:
                            raise HookStopRequested
                        if checked.continuation:
                            mutation = self.store.complete_assistant_item_committed(str(assistant["id"]))
                            self.events.publish(mutation, item=mutation.value)
                            run = run.model_copy(update={"model_context": ()})
                            continue
                    try:
                        mutation = self.store.complete_assistant_and_run_committed(
                            str(assistant["id"]), run.run_id,
                            expected_collaboration=agent_baseline,
                        )
                    except RunCompletionDeferred as deferred:
                        if deferred.reason == "cancel_requested":
                            raise RuntimeCancelled from deferred
                        mutation = self.store.complete_assistant_item_committed(str(assistant["id"]))
                        self.events.publish(mutation, item=mutation.value)
                        run = run.model_copy(update={"model_context": ()})
                        continue
                    self.events.publish(mutation, item=mutation.value[0], run=mutation.value[1])
                    return
            self._pause_at(run.run_id, SafePoint.AFTER_TOOL, cancel)
            guard_reason = None
            signature = None
            if outcome.status == "completed":
                post_facts = self.store.context_projection_facts(run.run_id)
                loop_state = guard.record_tool_result_state(
                    validation.tool_calls,
                    outcome.workspace_version,
                    outcome.reconciliation_epoch,
                    context_fact_frontier_hash=canonical_sha256([context_fact_frontier_hash(post_facts), permission_frontier, built.agent_message_ids, built.background_task_ids]),
                    active_error_fingerprints=outcome.error_fingerprints,
                )
                signature = guard.make_signature(
                    workspace_version=outcome.workspace_version,
                    diff_hash=outcome.diff_hash,
                    successful_tool_result_hashes=(
                        outcome.successful_tool_result_hashes
                    ),
                    context_fact_ids=(*outcome.context_fact_ids, *built.agent_message_ids, *built.background_task_ids),
                    error_fingerprints=outcome.error_fingerprints,
                    reconciliation_epoch=outcome.reconciliation_epoch,
                    reconciliation_required=post_facts.reconciliation_required,
                    managed_shell_poll=managed_poll,
                    new_user_input_ids=step.new_user_input_ids,
                    tool_call_fingerprint=tool_call_fingerprint(
                        validation.tool_calls
                    ),
                    loop_state_fingerprint=loop_state,
                )
                guard_reason = None if managed_poll and not outcome.error_fingerprints else guard.observe_progress(signature)
                if guard_reason == "recover_no_progress":
                    recovery_state = guard.mark_recovery_attempted()
                    signature = signature.model_copy(update={
                        "recovery_state_fingerprint": recovery_state,
                    })
            if outcome.status in {"completed", "paused", "sensitive_rejected"}:
                self.store.complete_current_step(
                    run.run_id, "completed", progress_signature=signature
                )
            if guard_reason == "recover_no_progress":
                mutation = self._pause_effective_time(run.run_id)
                if mutation is not None:
                    self.events.publish(mutation, run=mutation.value)
                consecutive_recoveries += 1
                self._wait_recovery_backoff(
                    run.run_id, "recover_no_progress", consecutive_recoveries, cancel
                )
                run = run.model_copy(update={
                    "model_context": (_loop_recovery_context("no_progress_state"),)
                })
                continue
            tool_decision = decisions.decide(
                sampling=sampled,
                tool_batch=outcome,
                pending_user_input=self.store.has_pending_input(run.run_id),
                loop_guard_result=guard_reason,
                cancelled=cancel.is_set(),
            )
            if tool_decision.action == LoopAction.PAUSE:
                if self.store.read_run(run.run_id)["status"] == "interrupted":
                    return
                consecutive_recoveries += 1
                self._wait_recovery_backoff(
                    run.run_id, "no_progress", consecutive_recoveries, cancel
                )
                run = run.model_copy(update={"model_context": (_loop_recovery_context(
                    "The previous tool route did not work. Respect its error and permissions; try an alternative or explain the remaining limitation."
                ),)})
                continue
            if tool_decision.action == LoopAction.FAIL:
                self._fail(run.run_id, "INTERNAL_ERROR")
                return
            if outcome.status == "sensitive_rejected":
                run = run.model_copy(
                    update={"model_context": (*run.model_context, *outcome.feedback)}
                )
                continue
            consecutive_recoveries = 0
            mutation = self._pause_effective_time(run.run_id)
            if mutation is not None:
                self.events.publish(mutation, run=mutation.value)
            run = run.model_copy(update={"model_context": ()})

    def _settle_sample_boundary(
        self,
        run_id: str,
        decision: LoopDecision,
        sampled: SamplingOutcome,
        validation: ToolBatchOutcome,
        built: ContextBuild,
        resources: RunResources,
        finalizer: RunFinalizer,
        cancel: threading.Event,
        agent_baseline: CollaborationState | None = None,
    ) -> SampleBoundaryAction:
        """Commit the sampling boundary before allowing another step or a tool."""
        if decision.action == LoopAction.CANCEL:
            raise RuntimeCancelled
        if decision.reason in {"pending_input", "model_follow_up"}:
            if sampled.assistant_item is not None:
                mutation = self.store.complete_assistant_item_committed(
                    str(sampled.assistant_item["id"])
                )
                self.events.publish(mutation, item=mutation.value)
            self.store.complete_current_step(run_id, "completed")
            return SampleBoundaryAction.REBUILD_CONTEXT
        if decision.action == LoopAction.CONTINUE and validation.status != "ready":
            return SampleBoundaryAction.REBUILD_CONTEXT
        if decision.action == LoopAction.PAUSE:
            self.store.complete_current_step(run_id, "failed", reason=decision.reason)
            finalizer.finalize(
                run_id, built.model_context, decision.reason or "loop_guard",
                cancel, instructions=built.instructions,
            )
            return SampleBoundaryAction.RETURN
        if decision.action == LoopAction.FAIL:
            self._fail(
                run_id,
                decision.failure.code if decision.failure else "INTERNAL_ERROR",
            )
            return SampleBoundaryAction.RETURN
        if decision.action == LoopAction.COMPLETE:
            from eidos_runtime.persistence.teams import TeamRepository
            if TeamRepository(self.store.database).has_undelivered_for_run(run_id):
                # Team messages arrived during this sample; read them first.
                if sampled.assistant_item is not None:
                    mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item['id']))
                    self.events.publish(mutation, item=mutation.value)
                self.store.complete_current_step(run_id, 'completed')
                return SampleBoundaryAction.REBUILD_CONTEXT
            awaited_background = self._sync_background(run_id, resources)
            if BackgroundTaskRepository(self.store.database).has_undelivered(run_id):
                # A background command ended while this answer was sampled.
                if sampled.assistant_item is not None:
                    mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item['id']))
                    self.events.publish(mutation, item=mutation.value)
                self.store.complete_current_step(run_id, 'completed')
                return SampleBoundaryAction.REBUILD_CONTEXT
            if self.collaboration:
                self.collaboration.stop_optional(run_id)
                if self.collaboration.repository.has_unread_messages(run_id):
                    if sampled.assistant_item is not None:
                        mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item['id']))
                        self.events.publish(mutation, item=mutation.value)
                    self.store.complete_current_step(run_id, 'completed')
                    return SampleBoundaryAction.REBUILD_CONTEXT
            if self.collaboration and (
                self.collaboration.repository.child_runs(run_id)
                or self.collaboration.repository.state(run_id) != agent_baseline
            ):
                if sampled.assistant_item is not None:
                    mutation = self.store.complete_assistant_item_committed(
                        str(sampled.assistant_item["id"])
                    )
                    self.events.publish(mutation, item=mutation.value)
                self.store.complete_current_step(run_id, "completed")
                if awaited_background:
                    self._await_background(run_id, resources, cancel)
                else:
                    self.collaboration.wait(
                        run_id, None, WaitAgents(), cancel=cancel,
                        keep_worker=resources.shell_process_manager.has_running(),
                        deadline=False,
                    )
                return SampleBoundaryAction.REBUILD_CONTEXT
            if awaited_background:
                # The answer stands; the Run keeps its Worker and resumes when
                # a background command ends or the user steers it.
                if sampled.assistant_item is not None:
                    mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item["id"]))
                    self.events.publish(mutation, item=mutation.value)
                self.store.complete_current_step(run_id, "completed")
                self._await_background(run_id, resources, cancel)
                return SampleBoundaryAction.REBUILD_CONTEXT
            assert sampled.assistant_item is not None
            resources.shell_process_manager.cleanup(close=False)
            if resources.hooks is not None:
                checked = resources.hooks.before_completion(str(sampled.assistant_item["id"]),
                    str(sampled.assistant_item.get("content", "")), cancel)
                if checked.stop:
                    raise HookStopRequested
                if checked.continuation:
                    from eidos_runtime.persistence.goals import GoalRepository
                    GoalRepository(self.store.database).invalidate_candidate(run_id)
                    mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item["id"]))
                    self.events.publish(mutation, item=mutation.value)
                    self.store.complete_current_step(run_id, "completed", reason="hook_continuation")
                    return SampleBoundaryAction.REBUILD_CONTEXT
            # Completion can still be deferred by input or child state in the
            # final transaction. Settle processes but keep the owner reusable;
            # RunResources closes admission when this Worker actually exits.
            self.store.complete_current_step(run_id, "completed")
            try:
                mutation = self.store.complete_assistant_and_run_committed(
                    str(sampled.assistant_item["id"]), run_id,
                    expected_collaboration=agent_baseline,
                )
            except RunCompletionDeferred as deferred:
                # Recheck inside the final transaction: input or child results
                # can arrive after the optimistic checks above.
                if deferred.reason == "cancel_requested":
                    raise RuntimeCancelled from deferred
                logger.info("Run completion deferred run_id=%s reason=%s", run_id, deferred.reason)
                mutation = self.store.complete_assistant_item_committed(str(sampled.assistant_item["id"]))
                self.events.publish(mutation, item=mutation.value)
                if deferred.reason == "active_children":
                    if self.collaboration is None:
                        raise InvalidRunStateError("active children require collaboration runtime") from deferred
                    self.collaboration.wait(run_id, None, WaitAgents(), deadline=False)
                return SampleBoundaryAction.REBUILD_CONTEXT
            item, completed = mutation.value
            self.events.publish(mutation, item=item, run=completed)
            self.state_machine.track(RuntimeState.COMPLETED, str(completed["status"]))
            return SampleBoundaryAction.RETURN
        if decision.action != LoopAction.CONTINUE or validation.status != "ready":
            raise RuntimeError("unexpected sampling boundary decision")
        return SampleBoundaryAction.EXECUTE_TOOLS

    def _run_context(
        self,
        run: dict[str, object],
        extension_snapshot: dict[str, object],
    ) -> RunContext:
        resolution = self.store.read_run_resolution_snapshot(str(run["id"]))
        policy = json.loads(resolution.sandbox_policy_json)
        permissions = BasePermissionProfile.model_validate_json(resolution.permission_profile_json)
        mode = run.get("approvalMode", "manual")
        if (
            policy.get("approvalMode", "manual") != mode
            or permissions.full_access != (mode == "full_access")
            or (mode == "full_access" and (
                policy.get("fullAccessConfirmation") != FULL_ACCESS_WARNING_VERSION
                or policy.get("sandboxType") != "none"
            ))
        ):
            raise InvalidRunStateError("run approval policy does not match permission snapshot")
        return RunContext(
            run_id=str(run["id"]),
            session_id=str(run["sessionId"]),
            model_id=str(run["modelId"]),
            model_profile=self.store.read_model_profile(str(run["id"])),
            model_context=(),
            extension_snapshot=extension_snapshot,
            extension_snapshot_hash=resolution.extension_snapshot_hash,
            resolution_snapshot=resolution,
        )

    def _emit_started(self, run_id: str, run: dict[str, object]) -> None:
        origin = run.get("goalOrigin")
        internal = isinstance(origin, dict) and origin.get("trigger") != "user_input"
        if not internal:
            from eidos_runtime.persistence.teams import TeamRepository
            internal = TeamRepository(self.store.database).automatic_origin(run_id) is not None
        user_item = None if internal else self.store.get_user_item(run_id)
        self.events.publish_event(
            self.store.read_runtime_start_event(run_id),
            run=run,
            item=user_item,
        )

    def _handle_sampling_failure(
        self, run_id: str, error: SamplingError, *, step: StepContext | None = None
    ) -> None:
        failure = error.failure
        known_reason = str(error) if str(error) in {"length", "content_filter", "incomplete", "incomplete_response", "empty_response"} else (
            "model_request_failed" if isinstance(error, SamplingRetryableError) else "protocol_error"
        )
        termination = RunTermination(
            stage="model",
            reason=(failure.reason or failure.code) if failure else known_reason,
            step_id=step.step_id if step else None,
            http_status=failure.status_code if failure else None,
        )
        if isinstance(error, SamplingRetryableError) and error.had_progress:
            self.store.complete_current_step(
                run_id, "failed", reason="model_stream_interrupted"
            )
            self._fail(run_id, "MODEL_STREAM_INTERRUPTED", termination=termination.model_copy(
                update={"reason": "model_stream_interrupted"}
            ))
            return
        code = "MODEL_REQUEST_FAILED"
        if isinstance(error, SamplingAuthenticationFailed):
            code = "MODEL_AUTHENTICATION_FAILED"
        elif isinstance(error, SamplingContextExceeded):
            code = "CONTEXT_INPUT_TOO_LARGE"
        elif isinstance(error, SamplingInvalidRequest):
            code = "MODEL_INVALID_REQUEST"
        elif isinstance(error, SamplingProtocolError):
            code = "MODEL_PROTOCOL_ERROR"
        elif isinstance(error, SamplingRateLimited):
            code = "MODEL_RATE_LIMITED"
        self._fail(run_id, code, termination=termination)

    def _wait_recovery_backoff(
        self,
        run_id: str,
        reason: str,
        consecutive: int,
        cancel: threading.Event,
        *,
        first_delay: float = 0.0,
    ) -> None:
        delay = _recovery_backoff_seconds(consecutive, first_delay=first_delay)
        if consecutive >= 2:
            logger.warning(
                "runtime_recovery_loop_backoff run_id=%s reason=%s consecutive=%d delay_s=%.1f",
                run_id,
                reason,
                consecutive,
                delay,
            )
        if delay > 0 and cancel.wait(delay):
            raise RuntimeCancelled

    @contextmanager
    def _shell_manager_registered(self, run_id: str, resources: RunResources) -> Iterator[None]:
        if self.on_shell_manager is None:
            yield
            return
        self.on_shell_manager(run_id, resources.shell_process_manager)
        try:
            yield
        finally:
            self.on_shell_manager(run_id, None)

    def _sync_background(self, run_id: str, resources: RunResources) -> dict[str, str]:
        return sync_background(
            BackgroundTaskRepository(self.store.database), self.events.publish,
            run_id, resources.shell_process_manager,
        )

    def _await_background(self, run_id: str, resources: RunResources, cancel: threading.Event) -> str:
        """Keep the Worker until a background command ends or the model is needed.

        Background processes belong to this Worker, so the Run never suspends
        durably here. The wait holds no transaction or execution permit and has
        no deadline; the user can stop the command or the Run. Required
        children are waited for in the same loop.
        """
        background = BackgroundTaskRepository(self.store.database)
        manager = resources.shell_process_manager
        targets: list[str] = []
        if self.collaboration is not None:
            try:
                targets = self.collaboration.repository.wait_targets(run_id, WaitAgents(timeout_ms=300000))
            except CollaborationRejected:
                self._check_cancel(run_id, cancel)
                raise
        mutation = background.set_waiting(run_id, True)
        if mutation.value:
            self.events.publish(mutation, run=self.store.read_run(run_id))
        logger.info("Run waits for background commands run_id=%s", run_id)
        reason = "idle"
        try:
            while True:
                if cancel.is_set():
                    raise RuntimeCancelled
                manager.activity.clear()
                awaited = self._sync_background(run_id, resources)
                if background.has_undelivered(run_id):
                    reason = "background_task"
                elif self.store.has_pending_input(run_id):
                    reason = "user_input"
                elif self.collaboration is not None and self.collaboration.repository.has_unread_messages(run_id):
                    reason = "agent_message"
                elif targets and self.collaboration is not None:
                    try:
                        _state, outcome = self.collaboration.repository.inspect_wait(
                            run_id, None, targets, "all", False, True)
                    except CollaborationRejected:
                        self._check_cancel(run_id, cancel)
                        raise
                    reason = outcome.reason if outcome is not None else "idle"
                if reason == "idle":
                    from eidos_runtime.persistence.teams import TeamRepository
                    if TeamRepository(self.store.database).has_undelivered_for_run(run_id):
                        reason = "team_message"
                if reason != "idle" or (not awaited and not targets):
                    logger.info("Background wait finished run_id=%s reason=%s", run_id, reason)
                    return reason
                manager.activity.wait(0.1)
        finally:
            mutation = background.set_waiting(run_id, False)
            if mutation.value:
                self.events.publish(mutation, run=self.store.read_run(run_id))

    def _check_cancel(self, run_id: str, cancel: threading.Event) -> None:
        if cancel.is_set() or self.store.read_run(run_id)["status"] in {
            "canceled",
            "interrupted",
        }:
            raise RuntimeCancelled

    def _pause_at(
        self, run_id: str, safe_point: SafePoint, cancel: threading.Event
    ) -> None:
        repository = self.store.long_task_repository()
        progress = repository.clear_legacy_capacity_pause(run_id)
        if progress is None:
            return
        progress = repository.record_safe_point(run_id, safe_point)
        if progress.status is LongTaskStatus.PAUSE_REQUESTED:
            if progress.git_head is not None:
                repository.record_snapshots(
                    run_id, git_head=self._observe_run_git_head(run_id)
                )
            progress = repository.mark_paused(run_id, safe_point)
        while progress.status in {
            LongTaskStatus.PAUSED,
            LongTaskStatus.RESUME_REQUESTED,
        }:
            if cancel.wait(0.05):
                raise RuntimeCancelled
            progress = repository.read(run_id) or progress

    def _capture_model_attempt_context(
        self,
        application: ContextApplication,
        step: StepContext,
        rule_snapshot: RuleResolutionSnapshot,
        repository_context: RunRepositoryContext,
    ) -> None:
        if step.context_budget is None:
            raise RuntimeError("model attempt context budget is required")
        retrieval = repository_context.retrieval
        snapshot = application.capture_and_persist_model_attempt(
            run_id=step.run_id,
            model_attempt_id=step.model_attempt_id,
            model_profile=step.model_profile,
            rule_snapshot=rule_snapshot,
            model_context=step.model_context,
            instructions=step.instructions.system_text,
            tool_definitions=step.tool_definitions,
            token_budget=step.context_budget,
            inventory_snapshot_id=(
                repository_context.inventory.snapshot_id
                if repository_context.inventory is not None else None
            ),
            index_snapshot_id=(
                repository_context.index.snapshot_id
                if repository_context.index is not None else None
            ),
            repository_map_snapshot_id=(
                repository_context.repository_map.snapshot_id
                if repository_context.repository_map is not None else None
            ),
            retrieval=retrieval,
        )
        progress_repository = self.store.long_task_repository()
        progress = progress_repository.read(step.run_id)
        if progress is not None:
            run_record = self.store.read_run(step.run_id)
            permission_hash = compute_permission_snapshot_hash(
                str(run_record.get("approvalMode") or "manual"),
                self.store.run_permission_grants(step.run_id),
            )
            progress_repository.record_snapshots(
                step.run_id,
                context_plan_id=snapshot.plan_id,
                context_snapshot_id=snapshot.snapshot_id,
                rule_snapshot_id=rule_snapshot.id,
                permission_snapshot_hash=permission_hash,
                git_head=(
                    self._observe_run_git_head(step.run_id)
                    if progress.git_head is not None else None
                ),
            )

    def _observe_run_git_head(self, run_id: str) -> str | None:
        """The Run's own commits move HEAD; keep the resume baseline current."""
        try:
            return observe_git_head(self.store.workspace_for_run(run_id).path)
        except Exception:
            return None

    def _resume_effective_time(self) -> None:
        self.active_started = self.monotonic()

    def _pause_effective_time(self, run_id: str):
        if self.active_started is None:
            return None
        elapsed_ms = max(
            0, int((self.monotonic() - self.active_started) * 1000 + 0.999)
        )
        self.active_started = None
        return self.store.add_effective_time_committed(run_id, elapsed_ms)

    def _fail(
        self, run_id: str, error_code: str, *, termination: RunTermination | None = None
    ) -> None:
        self.state_machine.track(RuntimeState.FAILED, error_code)
        termination = termination or RunTermination(
            stage="context" if error_code.startswith("CONTEXT_") else "runtime",
            reason=error_code,
        )
        self._pause_effective_time(run_id)
        self.store.complete_current_step(run_id, "failed", reason=termination.reason)
        mutation = self.store.fail_run_committed(run_id, error_code, termination=termination)
        items = {
            str(item["id"]): item for item in self.store.canceled_items_for_run(run_id)
        }
        self.events.publish(mutation, run=mutation.value, items=items)

    def _cancel(self, run_id: str) -> None:
        self.state_machine.track(RuntimeState.CANCELED, "run_canceled")
        self.store.complete_current_step(run_id, "canceled", reason="canceled")
        completed = self.store.read_run(run_id)
        if completed["status"] in {"running", "waiting_approval", "waiting_input", "waiting_agents", "finalizing"}:
            mutation = self.store.cancel_run_committed(run_id)
            items = {
                str(item["id"]): item
                for item in self.store.canceled_items_for_run(run_id)
            }
            self.events.publish(mutation, run=mutation.value, items=items)


def _context_state(built: ContextBuild) -> tuple[object, ...]:
    """Identify one projected context without using a retry counter."""
    return (
        built.facts.compaction_count,
        built.facts.current_user_goal_id,
        built.facts.candidate_overflow,
        tuple(item.item_id for item in built.facts.items),
    )


def _protocol_repair_step(
    step: StepContext,
    *,
    attempt_id: str,
    code: str,
    diagnostic: ProtocolDiagnostic | None = None,
) -> StepContext:
    repair_context: dict[str, object] = {
        "type": "protocol_error",
        "code": code,
    }
    if diagnostic is not None:
        for key, value in (
            ("toolName", diagnostic.tool_name),
            ("toolCallIndex", diagnostic.tool_call_index),
            ("toolCallCount", diagnostic.tool_call_count),
            ("validationPath", diagnostic.validation_path),
            ("validationCode", diagnostic.validation_code),
            ("toolDeclared", diagnostic.tool_declared),
        ):
            if value is not None:
                repair_context[key] = value
    model_context = (
        *step.model_context,
        repair_context,
    )
    budget = estimate_model_request_budget(
        model_context,
        instructions=step.instructions.system_text,
        instruction_layers=step.instructions.system_layers,
        tool_definitions=step.tool_definitions,
        context_window_tokens=step.model_profile.context_window_tokens,
        request_max_output_tokens=step.model_profile.max_output_tokens,
        wire_api=step.model_profile.wire_api,
    )
    return step.model_copy(update={
        "model_attempt_id": attempt_id,
        "model_context": model_context,
        "context_budget": budget,
    })


def _sampling_protocol_repair_code(error: SamplingError) -> str | None:
    if not isinstance(error, SamplingProtocolError):
        return None
    if error.failure is not None:
        return "protocol_error" if error.failure.code == "protocol_error" else None
    return "length" if str(error) == "length" else None


def _projection_state(built: ContextBuild) -> tuple[object, ...]:
    """Identify durable projection coverage, not a retry or compaction count."""
    summary_sources = (
        built.facts.compact_summary.source_item_ids
        if built.facts.compact_summary is not None else ()
    )
    return (
        summary_sources,
        built.facts.projection_candidate_count,
        built.facts.projection_candidate_bytes,
        built.facts.projection_omitted_count,
        built.facts.projection_omitted_bytes,
    )


def _recovery_backoff_seconds(attempt: int, *, first_delay: float = 0.0) -> float:
    """Exponential backoff (1s..30s) so repeated recovery loops stay cancelable without busy-spinning."""
    if attempt <= 1:
        return max(0.0, first_delay)
    return min(30.0, float(2 ** min(attempt - 2, 5)))


def _loop_recovery_context(reason: str) -> dict[str, object]:
    detail = (
        "This exact tool batch already completed in the current unchanged "
        "semantic state, and its durable result remains valid."
        if reason == "duplicate_tool_state"
        else "Execution returned to a previously observed semantic state "
        "without new durable evidence."
    )
    return {
        "type": "context",
        "sectionId": "runtime-loop-recovery",
        "content": (
            f"Runtime loop recovery: {detail} Do not repeat the same action. "
            "Choose a different investigation path, or finish with the "
            "evidence already collected."
        ),
    }


def _build_step_policy(
    permission_profile_json: str,
    sandbox_policy_json: str,
    workspace_root: str,
    available_tools: tuple[str, ...],
) -> StepPermissionPolicy:
    """Project the Run's base permissions and the current tool set into prompt context.

    Run grants stay out of the prompt: approving one would otherwise rewrite the
    system prompt and invalidate the provider's prefix cache for the whole
    history. The approving tool result already reports each grant.
    """
    import json

    effective = None
    try:
        base_permissions = BasePermissionProfile.model_validate_json(
            permission_profile_json
        )
        effective = materialize_effective_profile(base_permissions, allow_protected=True)
        network_enabled = effective.network_enabled
        writable_roots = tuple(
            entry.resolved_path
            for entry in effective.entries
            if entry.access.value in {"write", "execute"}
        )
    except Exception:
        network_enabled = False
        writable_roots = (workspace_root,)

    approval_mode = "manual"
    try:
        sandbox_data = json.loads(sandbox_policy_json)
        if isinstance(sandbox_data, dict):
            approval_mode = str(sandbox_data.get("approvalMode", "manual"))
        sandbox_type = (
            str(sandbox_data.get("sandboxType") or "none")
            if isinstance(sandbox_data, dict)
            else "none"
        )
    except Exception:
        sandbox_type = "none"

    if sandbox_type == "none":
        sandbox_mode = "none"
    elif writable_roots:
        sandbox_mode = "workspace-write"
    else:
        sandbox_mode = "read-only"

    shell_available = "run_shell" in available_tools
    allow_additional_permissions = shell_available and (
        not local_files.WINDOWS or current_mxc_helper() is not None
    )
    network_permission_requestable = bool(
        shell_available and allow_additional_permissions
    )
    allow_escalated = bool(
        shell_available
        and approval_mode != "full_access"
    )

    return StepPermissionPolicy(
        sandbox_mode=sandbox_mode,
        approval_mode=approval_mode,
        workspace_root=workspace_root,
        writable_roots=writable_roots,
        network_enabled=network_enabled,
        allow_additional_permissions=allow_additional_permissions,
        network_permission_requestable=network_permission_requestable,
        allow_escalated_execution=allow_escalated,
        available_tools=available_tools,
    )
