from __future__ import annotations

from eidos_runtime.domain.collaboration import ACTIVE_STATUSES

from dataclasses import dataclass
from enum import StrEnum
import json
import logging
import os
from pathlib import Path
import threading
import time
import uuid
from typing import Callable, Awaitable

import anyio
from opentelemetry import context as otel_context
from opentelemetry.context import Context

from eidos_runtime.db.storage import (
    InvalidRunStateError,
    ResourceNotFoundError,
    SessionStore,
    StorageError,
)
from eidos_runtime.model.client import ModelClient
from eidos_runtime.model.pydantic_ai_client import ModelClientLease
from eidos_runtime.runtime.approval import ApprovalDecision
from eidos_runtime.runtime.async_kernel import (
    AsyncKernelClosedError,
    RuntimeAsyncKernel,
    RuntimeAsyncTask,
)
from eidos_runtime.runtime.contracts import RuntimeCancelled
from eidos_runtime.runtime.shell_process_manager import ShellProcessManager, ShellProcessSessionNotFound
from eidos_runtime.runtime.engine import (
    RepositoryWorkspaceRuntimePort,
    RuntimeEngine,
)
from eidos_runtime.runtime.events import RuntimeEvents
from eidos_runtime.runtime.resource_registry import (
    ResourceRegistry,
    RuntimeResource,
    RuntimeResourceDiagnostic,
    RuntimeResourceKind,
)
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.runtime.hook_lifecycle import HookLifecycle
from eidos_runtime.sandbox.sensitive import default_scanner
from eidos_runtime.context.project_rules import ProjectRuleResolver
from eidos_runtime.persistence.rule_paths import RulePathRepository
from eidos_runtime.runtime.long_task import (
    RestartVerifier,
    ResumeVerifier,
    compute_permission_snapshot_hash,
    observe_git_head,
)
from eidos_runtime.runtime.runtime_dependencies import RuntimeDependencyCatalog
from eidos_runtime.infrastructure.browser_host import BrowserHost
from eidos_runtime.domain.long_task import (
    RESUMABLE_OUTCOMES,
    LongTaskProgress,
    LongTaskStatus,
    ResumeVerification,
    SafePoint,
)
from eidos_runtime.runtime.state_machine import RuntimeLifecycle
from eidos_runtime.sandbox.sensitive import SensitiveScanError, SensitiveScanner


logger = logging.getLogger("eidos.runtime")


class RunCancelTimeout(RuntimeError):
    pass


class RuntimeShutdownTimeout(RuntimeError):
    pass


class RunWorkerState(StrEnum):
    STARTING = "starting"
    RUNNING = "running"
    WAITING_APPROVAL = "waiting_approval"
    CANCEL_REQUESTED = "cancel_requested"
    CANCELING = "canceling"
    FINISHED = "finished"


class RuntimeControlState(StrEnum):
    RUNNING = "running"
    RECONFIGURING = "reconfiguring"
    DRAINING = "draining"


@dataclass
class RunHandle:
    run_id: str
    thread: threading.Thread
    cancellation: threading.Event
    state: RunWorkerState
    model_lease: ModelClientLease | None = None
    resource: RuntimeResource | None = None
    # The Worker's Shell manager while its RunResources are open.
    shell_manager: ShellProcessManager | None = None


@dataclass
class PendingApproval:
    run_id: str
    event: threading.Event
    decision: ApprovalDecision | None = None


@dataclass
class ManagedTask:
    task_id: str
    kind: str
    cancellation: threading.Event
    async_task_handle: RuntimeAsyncTask[None]
    resource: RuntimeResource
    async_request_resource: RuntimeResource | None
    persistent: bool = False


@dataclass(frozen=True)
class WorkerStart:
    run_id: str
    gate: threading.Event


@dataclass(frozen=True)
class _ObservedResumeState:
    workspace: tuple[str, int, int, int]
    git_head: str | None
    rule_snapshot_id: str | None
    index_snapshot_id: str | None
    context_plan_id: str | None
    permission_snapshot_hash: str | None
    pending_approval: bool


class RunSupervisor:
    """Owns FIFO execution and every Run worker control resource."""

    def __init__(
        self,
        store: SessionStore,
        model_for: Callable[[str], ModelClient | ModelClientLease],
        notify: Callable[[dict[str, object]], None],
        scan_feedback: Callable[[str], str],
        can_run: Callable[[], bool],
        shell_available: Callable[[], bool],
        sensitive: Callable[[], SensitiveScanner | None],
        cleanup: Callable[[], None] | None = None,
        engine_factory: type[RuntimeEngine] = RuntimeEngine,
        *,
        cancel_timeout: float = 6.0,
        shutdown_timeout: float = 6.0,
        resource_registry: ResourceRegistry | None = None,
        repository_runtime: RepositoryWorkspaceRuntimePort | None = None,
        runtime_dependency_catalog: RuntimeDependencyCatalog | None = None,
    ) -> None:
        self.store = store
        self.model_for = model_for
        self.notify = notify
        self.scan_feedback = scan_feedback
        self.can_run = can_run
        self.shell_available = shell_available
        self.sensitive = sensitive
        self.cleanup = cleanup
        self.engine_factory = engine_factory
        self.cancel_timeout = cancel_timeout
        self.shutdown_timeout = shutdown_timeout
        self.resources = resource_registry or ResourceRegistry()
        self.lock = threading.RLock()
        self._handles: dict[str, RunHandle] = {}
        self._run_trace_contexts: dict[str, Context] = {}
        self._managed_tasks: dict[str, ManagedTask] = {}
        self._request_drain: Callable[[], bool] | None = None
        self.approval_lock = threading.RLock()
        self.pending_approvals: dict[str, PendingApproval] = {}
        self.lifecycle = RuntimeLifecycle.RUNNING
        self.control_state = RuntimeControlState.RUNNING
        self.events = RuntimeEvents(notify, store=store)
        self.hooks = HookLifecycle(store, self.resources, self.events, sensitive() or default_scanner())
        self._async_kernel: RuntimeAsyncKernel | None = None
        self._async_kernel_frozen = False
        self.repository_runtime = repository_runtime
        self._runtime_dependency_catalog = runtime_dependency_catalog
        self._browser_host: BrowserHost | None = None
        self.checkpoint_capture: Callable[[str], object] | None = None
        from eidos_runtime.application.collaboration import CollaborationApplication

        self.collaboration = CollaborationApplication(store, self.schedule_next, self.cancel_agent, self.events.deliver_pending)
        from eidos_runtime.application.teams import TeamApplication

        self.teams = TeamApplication(store, workspaces=lambda: self.collaboration.workspaces, cancel=self.cancel_agent,
                                     publish=self.events.deliver_pending, schedule=self.schedule_next)
        self.collaboration.teams = self.teams
        self._agent_maintenance: RuntimeAsyncTask[None] | None = None
        self._channel_maintenance: RuntimeAsyncTask[None] | None = None
        self._automation_maintenance: RuntimeAsyncTask[None] | None = None
        self.on_session_idle: Callable[[], None] | None = None

    def start_channel_service(self, target: Callable[[], Awaitable[None]]) -> None:
        with self.lock:
            if self._async_kernel is None or self._channel_maintenance is not None:
                raise RuntimeError("channel service cannot be started")
            self._channel_maintenance = self._async_kernel.start_task(target, owner_id="channel-service")

    def start_automation_service(self, target: Callable[[], Awaitable[None]]) -> None:
        with self.lock:
            if self._async_kernel is None or self._automation_maintenance is not None:
                raise RuntimeError("automation service cannot be started")
            self._automation_maintenance = self._async_kernel.start_task(target, owner_id="automation-scheduler")

    def bind_async_kernel(self, kernel: RuntimeAsyncKernel) -> None:
        """Bind the process-owned kernel before the first Run is dispatched."""
        with self.lock:
            if (
                self.lifecycle is not RuntimeLifecycle.RUNNING
                or self.control_state is not RuntimeControlState.RUNNING
                or self._async_kernel_frozen
            ):
                raise RuntimeError("runtime async kernel binding is frozen")
            if self._async_kernel is not None and self._async_kernel is not kernel:
                raise RuntimeError("runtime async kernel is already bound")
            self._async_kernel = kernel
            self.hooks.kernel = kernel

    @property
    def async_kernel(self) -> RuntimeAsyncKernel | None:
        with self.lock:
            return self._async_kernel

    def bind_runtime_dependency_catalog(
        self, catalog: RuntimeDependencyCatalog | None
    ) -> None:
        """Bind the process-owned dependency catalog before the first Run."""
        with self.lock:
            if (
                self.lifecycle is not RuntimeLifecycle.RUNNING
                or self.control_state is not RuntimeControlState.RUNNING
                or self._async_kernel_frozen
            ):
                raise RuntimeError("runtime dependency catalog binding is frozen")
            if (
                self._runtime_dependency_catalog is not None
                and self._runtime_dependency_catalog is not catalog
            ):
                raise RuntimeError("runtime dependency catalog is already bound")
            self._runtime_dependency_catalog = catalog

    @property
    def runtime_dependency_catalog(self) -> RuntimeDependencyCatalog | None:
        with self.lock:
            return self._runtime_dependency_catalog

    def bind_request_drain(self, drain: Callable[[], bool]) -> None:
        """Bind the protocol request drain that shutdown must finish first.

        Requests run on the async kernel; quiescence requires that none is still
        executing when Runs, managed tasks and resources are checked.
        """
        with self.lock:
            self._request_drain = drain

    def bind_browser_host(self, host: BrowserHost) -> None:
        """Bind the process-owned Chrome host; its managed task owns shutdown."""
        with self.lock:
            if self._browser_host is not None and self._browser_host is not host:
                raise RuntimeError("browser host is already bound")
            self._browser_host = host

    @property
    def browser_host(self) -> BrowserHost | None:
        with self.lock:
            return self._browser_host

    def prepare_next(self) -> WorkerStart | None:
        if (
            self.lifecycle is not RuntimeLifecycle.RUNNING
            or self.store.health_state != "ready"
            or not self.can_run()
        ):
            return None
        with self.lock:
            if (
                self.lifecycle is not RuntimeLifecycle.RUNNING
                or self.control_state is not RuntimeControlState.RUNNING
            ):
                return None
            for waiting_id in self.store.waiting_approval_run_ids():
                if waiting_id not in self._handles:
                    self._async_kernel_frozen = True
                    return self._start_worker_locked(waiting_id)
            claimed = self.store.claim_next_run_committed(tuple(self._handles))
            if claimed is None:
                return None
            run_id = str(claimed.value["id"])
            self._async_kernel_frozen = True
            return self._start_worker_locked(run_id)

    def schedule_next(self) -> None:
        if self.store.health_state == "ready" and self.lifecycle is RuntimeLifecycle.RUNNING:
            self._ensure_agent_maintenance()
            self.collaboration.repository.wake()
            # A parent can fail without ever calling wait_agents. Its children
            # must be settled before the scheduler considers another Run.
            self._cancel_orphan_agents()
        while True:
            start = self.prepare_next()
            if start is None:
                return
            start.gate.set()

    async def _maintain_agents(self) -> None:
        # One kernel-owned timer restores persisted deadlines after restart.
        # Polling wakes the scheduler, never the model, and creates no thread.
        try:
            while self.lifecycle is RuntimeLifecycle.RUNNING:
                await anyio.sleep(0.5)
                if self.store.health_state == "ready":
                    try:
                        await anyio.to_thread.run_sync(self._settle_agents)
                    except Exception:
                        logger.exception("Agent scheduling failed; durable state retained")
                    if not self.collaboration.repository.has_pending_waits():
                        return
        finally:
            with self.lock:
                self._agent_maintenance = None

    def _ensure_agent_maintenance(self) -> None:
        if not self.collaboration.repository.has_pending_waits():
            return
        with self.lock:
            if (
                self._agent_maintenance is not None
                or self.lifecycle is not RuntimeLifecycle.RUNNING
                or self.control_state is not RuntimeControlState.RUNNING
                or self._async_kernel is None
            ):
                return
            self._agent_maintenance = self._async_kernel.start_task(
                self._maintain_agents, owner_id="collaboration"
            )

    def _settle_agents(self) -> None:
        if self.lifecycle is not RuntimeLifecycle.RUNNING:
            return
        self.schedule_next()
        self.events.deliver_pending()

    def _cancel_orphan_agents(self) -> None:
        for run_id in self.collaboration.repository.orphan_runs():
            self.cancel_agent(run_id)

    def _register_shell_manager(self, run_id: str, manager: ShellProcessManager | None) -> None:
        with self.lock:
            handle = self._handles.get(run_id)
            if handle is not None:
                handle.shell_manager = manager

    def release_foreground_command(self, run_id: str, tool_call_id: str) -> bool:
        """Move a command the Run waits for into the background, like Ctrl+B."""
        with self.lock:
            handle = self._handles.get(run_id)
            manager = handle.shell_manager if handle is not None else None
        return manager is not None and manager.release(tool_call_id)

    def stop_background_command(self, run_id: str, shell_session_id: str) -> bool:
        """Stop one Shell command of a live Run for the user; the Run continues."""
        with self.lock:
            handle = self._handles.get(run_id)
            manager = handle.shell_manager if handle is not None else None
        if manager is None:
            return False
        try:
            return manager.stop(shell_session_id)
        except ShellProcessSessionNotFound:
            return False

    def cancel_agent(self, run_id: str) -> None:
        if self.store.read_run(run_id)["status"] not in ACTIVE_STATUSES:
            return
        try:
            self.events.publish(self.store.request_cancel_committed(run_id))
        except InvalidRunStateError:
            if self.store.read_run(run_id)["status"] in ACTIVE_STATUSES:
                raise
            return
        if not self.request_cancel(run_id):
            try:
                self.store.cancel_run(run_id)
            except InvalidRunStateError:
                if self.store.read_run(run_id)["status"] in ACTIVE_STATUSES:
                    raise
        if self.store.read_run(run_id)["status"] not in ACTIVE_STATUSES:
            self.collaboration.take_trace_context(run_id)
            with self.lock:
                if run_id not in self._handles:
                    self._run_trace_contexts.pop(run_id, None)
        self.events.deliver_pending()

    @staticmethod
    def release(start: WorkerStart | None) -> None:
        if start is not None:
            start.gate.set()

    def abort(self, start: WorkerStart | None) -> None:
        if start is None:
            return
        self.request_cancel(start.run_id)
        start.gate.set()

    def cancel_run(
        self, run_id: str, *, operation_id: str | None = None
    ) -> dict[str, object]:
        hit_fault("cancel_claim_race")
        self.store.read_run(run_id)
        self.events.publish(self.store.request_cancel_committed(run_id))
        for child_id in self.collaboration.repository.child_runs(run_id):
            self.cancel_agent(child_id)
        task_repository = self.store.long_task_repository()
        task = task_repository.read(run_id)
        if task is not None and task.status not in {
            LongTaskStatus.CANCELED,
            LongTaskStatus.COMPLETED,
            LongTaskStatus.FAILED,
            LongTaskStatus.INTERRUPTED,
        }:
            task_repository.request_cancel(run_id)
        with self.lock:
            handle = self._handles.get(run_id)
            if handle is None:
                result = self.store.cancel_run(run_id, operation_id=operation_id)
                self._settle_long_task(run_id, canceled=True)
                return result
            mutation = self.store.request_cancel_committed(run_id)
            handle.state = RunWorkerState.CANCEL_REQUESTED
            handle.cancellation.set()
        self.events.publish(mutation, run=mutation.value)
        self._release_approval_waits(run_id)
        handle.thread.join(timeout=self.cancel_timeout)
        if handle.thread.is_alive():
            failed = self.store.mark_cancel_failed_committed(
                run_id, "RUN_CANCEL_TIMEOUT"
            )
            self.events.publish(failed, run=failed.value)
            raise RunCancelTimeout("RUN_CANCEL_TIMEOUT")
        current = self.store.read_run(run_id)
        if operation_id is not None:
            current = self.store.record_operation_result(
                operation_id,
                "run/cancel",
                {"runId": run_id},
                current,
            )
        if current["status"] not in {"canceled", "interrupted"}:
            raise InvalidRunStateError("run cancellation did not complete")
        return current

    def run_status(self, run_id: str) -> LongTaskProgress | None:
        self.store.read_run(run_id)
        return self.store.long_task_progress(run_id)

    def resume_run(self, run_id: str) -> LongTaskProgress:
        repository = self.store.long_task_repository()
        current = repository.request_resume(run_id)
        frozen_workspace = self.store.workspace_for_run(run_id)
        verification = self._verify_resume_state(
            run_id, current, workspace_path=frozen_workspace.path
        )
        current = repository.record_verification(run_id, verification)
        if verification.outcome in RESUMABLE_OUTCOMES:
            return repository.mark_resumed(run_id)
        # A blocked resume must not strand the Run in RESUME_REQUESTED: the
        # engine keeps waiting there and request_resume only accepts PAUSED.
        return repository.decline_resume(run_id)

    def verify_restart_state(self) -> tuple[LongTaskProgress, ...]:
        repository = self.store.long_task_repository()
        verified: list[LongTaskProgress] = []
        for current in repository.list_resumable():
            verification = self._verify_resume_state(
                current.run_id, current, workspace_path=Path(current.workspace_path)
            )
            verified.append(
                repository.record_restart_verification(
                    current.run_id, RestartVerifier.verify(current, verification)
                )
            )
        return tuple(verified)

    def _verify_resume_state(
        self, run_id: str, expected: LongTaskProgress, *, workspace_path: Path
    ) -> ResumeVerification:
        observed = self._observe_resume_state(run_id, expected, workspace_path=workspace_path)
        return ResumeVerifier.verify(
            run_id=run_id,
            expected_workspace=(
                expected.workspace_path,
                expected.workspace_device,
                expected.workspace_inode,
                expected.workspace_owner,
            ),
            current_workspace=observed.workspace,
            expected_git_head=expected.git_head,
            current_git_head=observed.git_head,
            expected_rule_snapshot_id=expected.rule_snapshot_id,
            current_rule_snapshot_id=observed.rule_snapshot_id,
            expected_index_snapshot_id=expected.index_snapshot_id,
            current_index_snapshot_id=observed.index_snapshot_id,
            expected_context_plan_id=expected.context_plan_id,
            current_context_plan_id=observed.context_plan_id,
            expected_permission_snapshot_hash=expected.permission_snapshot_hash,
            current_permission_snapshot_hash=observed.permission_snapshot_hash,
            pending_approval=observed.pending_approval,
            side_effects_may_exist=expected.side_effects_may_exist,
        )

    def _observe_resume_state(
        self, run_id: str, expected: LongTaskProgress, *, workspace_path: Path
    ) -> _ObservedResumeState:
        """Read the facts a resume is compared against, without side effects.

        The Git baseline is refreshed at every model step and pause point, so a
        HEAD change here came from outside the Run. Repository indexing is not
        activated: the Run keeps the generation it captured at start, and its
        latest persisted Context plan is the index it actually used.
        """
        try:
            workspace_stat = os.stat(workspace_path, follow_symlinks=False)
            current_workspace: tuple[str, int, int, int] = (
                str(workspace_path),
                workspace_stat.st_dev,
                workspace_stat.st_ino,
                workspace_stat.st_uid,
            )
        except OSError:
            current_workspace = (str(workspace_path), -1, -1, -1)

        current_git_head = (
            observe_git_head(workspace_path) if expected.git_head is not None else None
        )

        with self.store.database.read_scope(), self.store.database.lock:
            connection = self.store.database.connection()
            plan_row = connection.execute(
                "SELECT id, rule_snapshot_id, index_snapshot_id "
                "FROM context_plans WHERE run_id = ? ORDER BY rowid DESC LIMIT 1",
                (run_id,),
            ).fetchone()
            pending_approval = bool(
                connection.execute(
                    "SELECT 1 FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1",
                    (run_id,),
                ).fetchone()
            )

        current_context_plan_id = (
            None
            if expected.context_plan_id is None
            else (str(plan_row["id"]) if plan_row is not None else None)
        )

        try:
            is_projectless = self.store.run_is_projectless(run_id)
        except Exception:
            is_projectless = False

        current_rule_snapshot_id: str | None = None
        if expected.rule_snapshot_id is not None:
            if (
                plan_row is not None
                and plan_row["rule_snapshot_id"] != expected.rule_snapshot_id
            ):
                current_rule_snapshot_id = str(plan_row["rule_snapshot_id"])
            elif not is_projectless:
                try:
                    effective_cwd = self.store.effective_cwd_for_run(
                        run_id, workspace_root=workspace_path
                    )
                    current_rule_snapshot_id = ProjectRuleResolver().resolve(
                        workspace_path,
                        effective_cwd,
                        RulePathRepository(self.store.database).touched_paths(run_id),
                    ).id
                except Exception:
                    current_rule_snapshot_id = None
            else:
                current_rule_snapshot_id = (
                    str(plan_row["rule_snapshot_id"])
                    if plan_row is not None and plan_row["rule_snapshot_id"] is not None
                    else expected.rule_snapshot_id
                )

        current_index_snapshot_id = expected.index_snapshot_id
        if (
            expected.index_snapshot_id is not None
            and plan_row is not None
            and plan_row["index_snapshot_id"] is not None
        ):
            current_index_snapshot_id = str(plan_row["index_snapshot_id"])

        current_permission_snapshot_hash: str | None = None
        if expected.permission_snapshot_hash is not None:
            try:
                run_record = self.store.read_run(run_id)
                current_permission_snapshot_hash = compute_permission_snapshot_hash(
                    str(run_record.get("approvalMode") or "manual"),
                    self.store.run_permission_grants(run_id),
                )
            except Exception:
                current_permission_snapshot_hash = None

        return _ObservedResumeState(
            workspace=current_workspace,
            git_head=current_git_head,
            rule_snapshot_id=current_rule_snapshot_id,
            index_snapshot_id=current_index_snapshot_id,
            context_plan_id=current_context_plan_id,
            permission_snapshot_hash=current_permission_snapshot_hash,
            pending_approval=pending_approval,
        )

    def _initialize_long_task(self, run_id: str) -> LongTaskProgress:
        workspace = self.store.workspace_for_run(run_id)
        git_head = observe_git_head(workspace.path)
        try:
            run_record = self.store.read_run(run_id)
            permission_snapshot_hash: str | None = compute_permission_snapshot_hash(
                str(run_record.get("approvalMode") or "manual"),
                self.store.run_permission_grants(run_id),
            )
        except Exception:
            permission_snapshot_hash = None
        return self.store.long_task_repository().initialize(
            run_id=run_id,
            workspace_path=str(workspace.path),
            workspace_device=workspace.device,
            workspace_inode=workspace.inode,
            workspace_owner=workspace.owner,
            git_head=git_head,
            permission_snapshot_hash=permission_snapshot_hash,
        )

    def request_cancel(self, run_id: str) -> bool:
        with self.lock:
            handle = self._handles.get(run_id)
            if handle is None or handle.state is RunWorkerState.FINISHED:
                return False
            handle.state = RunWorkerState.CANCEL_REQUESTED
            handle.cancellation.set()
        self._release_approval_waits(run_id)
        return True

    def request_approval(
        self, params: dict[str, object], cancel: threading.Event
    ) -> ApprovalDecision:
        run_id = str(params["runId"])
        request_id = f"server-approval-{uuid.uuid4()}"
        pending = PendingApproval(run_id, threading.Event())
        with self.approval_lock:
            self.pending_approvals[request_id] = pending
        try:
            self._record_safe_point(run_id, SafePoint.WAITING_APPROVAL)
            self._park_active_worker(run_id)
            self.notify(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "method": "item/requestApproval",
                    "params": params,
                }
            )
            while not pending.event.wait(0.1):
                if cancel.is_set() or self.lifecycle is not RuntimeLifecycle.RUNNING:
                    return ApprovalDecision("reject")
            return pending.decision or ApprovalDecision("reject")
        finally:
            with self.lock:
                handle = self._handles.get(run_id)
                if (
                    handle is not None
                    and handle.thread is threading.current_thread()
                    and handle.state is RunWorkerState.WAITING_APPROVAL
                    and not cancel.is_set()
                    and self.lifecycle is RuntimeLifecycle.RUNNING
                ):
                    handle.state = RunWorkerState.RUNNING
            with self.approval_lock:
                self.pending_approvals.pop(request_id, None)

    def submit_approval_response(
        self,
        *,
        request_id: str,
        decision: str,
        feedback: str | None,
    ) -> bool:
        with self.approval_lock:
            pending = self.pending_approvals.get(request_id)
            if pending is None or pending.event.is_set():
                return False
            try:
                scanned = self.scan_feedback(feedback) if feedback is not None else None
                pending.decision = ApprovalDecision(decision, scanned)
            except (ValueError, SensitiveScanError):
                pending.decision = ApprovalDecision("reject")
            pending.event.set()
            return True

    def wait(self, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        with self.lock:
            workers = tuple(handle.thread for handle in self._handles.values())
        for worker in workers:
            worker.join(timeout=max(0.0, deadline - time.monotonic()))

    def shutdown(self) -> None:
        with self.lock:
            if self.lifecycle in {
                RuntimeLifecycle.QUIESCENT,
                RuntimeLifecycle.CLOSED,
            }:
                return
            self.lifecycle = RuntimeLifecycle.DRAINING
            self.control_state = RuntimeControlState.DRAINING
            request_drain, self._request_drain = self._request_drain, None
        requests_quiescent = request_drain() if request_drain is not None else True
        try:
            run_ids = self.store.nonterminal_run_ids()
        except StorageError:
            run_ids = ()
        with self.lock:
            handled = frozenset(self._handles)
        for run_id in run_ids:
            if run_id in handled:
                try:
                    mutation = self.store.request_cancel_committed(run_id)
                    self.events.publish(mutation, run=mutation.value)
                except InvalidRunStateError:
                    pass
                self.request_cancel(run_id)
            else:
                try:
                    mutation = self.store.cancel_run_committed(run_id)
                    self.events.publish(mutation, run=mutation.value)
                except InvalidRunStateError:
                    pass
        with self.lock:
            active_ids = tuple(self._handles)
            tasks = tuple(self._managed_tasks.values())
            maintenance = self._agent_maintenance
            channel = self._channel_maintenance
            if channel is not None:
                channel.cancel()
            automation = self._automation_maintenance
            if automation is not None:
                automation.cancel()
            if maintenance is not None:
                maintenance.cancel()
            for task in tasks:
                task.cancellation.set()
        hit_fault("shutdown_tool_completion_race")
        self._release_approval_waits()
        self.wait(self.shutdown_timeout)
        self.wait_managed_tasks(self.shutdown_timeout, include_services=True)
        if maintenance is not None:
            maintenance.wait(self.shutdown_timeout)
        if channel is not None:
            channel.wait(self.shutdown_timeout)
        if automation is not None:
            automation.wait(self.shutdown_timeout)
        try:
            self.hooks.close()
        except (RuntimeError, ExceptionGroup) as error:
            raise RuntimeShutdownTimeout("RUNTIME_SHUTDOWN_TIMEOUT") from error
        registered = tuple(
            resource
            for resource in self.resources.active_resources()
            if resource.kind is not RuntimeResourceKind.ASYNC_KERNEL
        )
        if (
            not requests_quiescent
            or self.has_active_workers()
            or self.has_active_model_leases()
            or self.has_active_managed_tasks(include_services=True)
            or registered
        ):
            for run_id in active_ids:
                try:
                    failed = self.store.mark_cancel_failed_committed(
                        run_id, "RUNTIME_SHUTDOWN_TIMEOUT"
                    )
                    self.events.publish(failed, run=failed.value)
                except (InvalidRunStateError, ResourceNotFoundError):
                    pass
            logger.warning(
                "Runtime shutdown timed out; active resources: %s",
                json.dumps(
                    self._shutdown_diagnostics(registered),
                    ensure_ascii=True,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
            )
            raise RuntimeShutdownTimeout("RUNTIME_SHUTDOWN_TIMEOUT")
        with self.store.lock:
            connection = self.store.connection
            if connection is not None:
                connection.execute("SELECT 1").fetchone()
        with self.lock:
            self.lifecycle = RuntimeLifecycle.QUIESCENT

    def close(self) -> None:
        self.shutdown()
        self.store.close()
        with self.lock:
            self.lifecycle = RuntimeLifecycle.CLOSED

    def has_active_workers(self) -> bool:
        with self.lock:
            return any(
                handle.state is not RunWorkerState.FINISHED
                for handle in self._handles.values()
            )

    def has_active_model_leases(self) -> bool:
        with self.lock:
            return any(
                handle.model_lease is not None and not handle.model_lease.closed
                for handle in self._handles.values()
            )

    def handle_state(self, run_id: str) -> RunWorkerState | None:
        with self.lock:
            handle = self._handles.get(run_id)
            return handle.state if handle is not None else None

    def start_managed_task(
        self,
        kind: str,
        target: Callable[[threading.Event], None],
        *,
        operation_id: str | None = None,
        persistent: bool = False,
    ) -> bool:
        task_id = str(uuid.uuid4())
        cancellation = threading.Event()
        registered = threading.Event()

        def run_in_worker() -> None:
            registered.wait()
            try:
                target(cancellation)
            except Exception:
                resource.fail("MANAGED_TASK_FAILED")
                if async_resource is not None:
                    async_resource.fail("MANAGED_TASK_FAILED")
                logger.exception("Runtime managed task failed: %s", kind)
                raise
            finally:
                if async_resource is not None:
                    async_resource.close()
                resource.close()
                with self.lock:
                    self._managed_tasks.pop(task_id, None)

        async def run() -> None:
            # Task submission holds self.lock while the portal schedules us.
            # Cleanup must stay on the worker: taking that lock on the event
            # loop can deadlock the portal against a concurrent submission.
            # Accepted work owns its cleanup even if kernel cancellation arrives
            # before a worker is available; cancellation is cooperative via Event.
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(run_in_worker)

        resource = self.resources.register(
            RuntimeResourceKind.MANAGED_TASK,
            owner_id=task_id,
            cancel=cancellation.set,
        )
        async_resource = (
            self.resources.register(
                RuntimeResourceKind.ASYNC_REQUEST,
                owner_id=operation_id,
                cancel=cancellation.set,
            )
            if operation_id is not None
            else None
        )
        with self.lock:
            if (
                self.lifecycle is not RuntimeLifecycle.RUNNING
                or self.control_state is not RuntimeControlState.RUNNING
                or self._async_kernel is None
            ):
                if async_resource is not None:
                    async_resource.close()
                resource.close()
                return False
            try:
                handle = self._async_kernel.start_task(
                    run,
                    owner_id=f"managed:{task_id}",
                )
            except (AsyncKernelClosedError, RuntimeError):
                if async_resource is not None:
                    async_resource.close()
                resource.close()
                return False
            self._managed_tasks[task_id] = ManagedTask(
                task_id,
                kind,
                cancellation,
                handle,
                resource,
                async_resource,
                persistent,
            )
            resource.start()
            if async_resource is not None:
                async_resource.start()
            registered.set()
        return True

    def has_active_managed_tasks(self, *, include_services: bool = False) -> bool:
        with self.lock:
            return any(
                not task.async_task_handle.done()
                for task in self._managed_tasks.values()
                if include_services or not task.persistent
            )

    def wait_managed_tasks(self, timeout: float, *, include_services: bool = False) -> bool:
        deadline = time.monotonic() + timeout
        with self.lock:
            tasks = tuple(self._managed_tasks.values())
        for task in tasks:
            if include_services or not task.persistent:
                task.async_task_handle.wait(max(0.0, deadline - time.monotonic()))
        return not self.has_active_managed_tasks(include_services=include_services)

    def _shutdown_diagnostics(
        self,
        registered: tuple[RuntimeResourceDiagnostic, ...],
    ) -> list[dict[str, object]]:
        diagnostics = [
            {
                "kind": resource.kind.value,
                "owner_id": resource.owner_id,
                "state": resource.state.value,
                "deadline": resource.deadline,
                "diagnostic_code": resource.diagnostic_code,
            }
            for resource in registered[:100]
        ]
        represented = {
            (str(value["kind"]), str(value["owner_id"])) for value in diagnostics
        }
        with self.lock:
            handles = tuple(self._handles.values())
            managed = tuple(self._managed_tasks.values())
        for handle in handles:
            if len(diagnostics) >= 100:
                break
            if (
                handle.state is not RunWorkerState.FINISHED
                and (RuntimeResourceKind.RUN_WORKER.value, handle.run_id)
                not in represented
            ):
                diagnostics.append(
                    {
                        "kind": RuntimeResourceKind.RUN_WORKER.value,
                        "owner_id": handle.run_id,
                        "state": handle.state.value,
                        "deadline": None,
                        "diagnostic_code": "RUNTIME_SHUTDOWN_TIMEOUT",
                    }
                )
            if (
                len(diagnostics) < 100
                and handle.model_lease is not None
                and not handle.model_lease.closed
                and (RuntimeResourceKind.MODEL_LEASE.value, handle.run_id)
                not in represented
            ):
                diagnostics.append(
                    {
                        "kind": RuntimeResourceKind.MODEL_LEASE.value,
                        "owner_id": handle.run_id,
                        "state": "running",
                        "deadline": None,
                        "diagnostic_code": "RUNTIME_SHUTDOWN_TIMEOUT",
                    }
                )
        for task in managed:
            if len(diagnostics) >= 100:
                break
            if (
                not task.async_task_handle.done()
                and (RuntimeResourceKind.MANAGED_TASK.value, task.task_id)
                not in represented
            ):
                diagnostics.append(
                    {
                        "kind": RuntimeResourceKind.MANAGED_TASK.value,
                        "owner_id": task.task_id,
                        "state": task.async_task_handle.state.value,
                        "deadline": task.async_task_handle.deadline,
                        "diagnostic_code": (
                            task.async_task_handle.diagnostics().diagnostic_code
                        ),
                    }
                )
        return diagnostics

    def _release_approval_waits(self, run_id: str | None = None) -> None:
        with self.approval_lock:
            for pending in tuple(self.pending_approvals.values()):
                if run_id is not None and pending.run_id != run_id:
                    continue
                if not pending.event.is_set():
                    pending.decision = ApprovalDecision("reject")
                    pending.event.set()

    def _start_worker_locked(self, run_id: str) -> WorkerStart:
        if run_id in self._handles:
            raise RuntimeError("run already has a worker")
        cancellation = threading.Event()
        gate = threading.Event()
        parent_context = self.collaboration.take_trace_context(run_id)
        if parent_context is None:
            parent_context = self._run_trace_contexts.get(run_id)
        if parent_context is None:
            parent_context = otel_context.get_current()
        self._run_trace_contexts[run_id] = parent_context

        def run_with_trace_context() -> None:
            token = otel_context.attach(parent_context)
            try:
                self._run_worker(run_id, cancellation, gate)
            finally:
                otel_context.detach(token)

        worker = threading.Thread(
            target=run_with_trace_context,
            name=f"eidos-run-{run_id}",
        )
        resource = self.resources.register(
            RuntimeResourceKind.RUN_WORKER,
            owner_id=run_id,
            cancel=cancellation.set,
        )
        self._handles[run_id] = RunHandle(
            run_id=run_id,
            thread=worker,
            cancellation=cancellation,
            state=RunWorkerState.STARTING,
            resource=resource,
        )
        worker.start()
        resource.start()
        return WorkerStart(run_id, gate)

    def _run_worker(
        self,
        run_id: str,
        cancellation: threading.Event,
        start_gate: threading.Event,
    ) -> None:
        with self.lock:
            handle = self._handles.get(run_id)
            if handle is None:
                handle = RunHandle(
                    run_id,
                    threading.current_thread(),
                    cancellation,
                    RunWorkerState.STARTING,
                )
                self._handles[run_id] = handle
        start_gate.wait()
        try:
            self.store.read_run(run_id)
            leased = self.model_for(run_id)
            lease = (
                leased
                if isinstance(leased, ModelClientLease)
                else ModelClientLease(leased)
            )
            with self.lock:
                handle.model_lease = lease
                handle.state = RunWorkerState.RUNNING
            if self.store.long_task_progress(run_id) is None:
                self._initialize_long_task(run_id)
            engine_kwargs: dict[str, object] = {
                "sensitive": self.sensitive(),
                "resource_registry": self.resources,
                "events": self.events,
            }
            if self.engine_factory is RuntimeEngine:
                engine_kwargs["collaboration"] = self.collaboration
                engine_kwargs["async_kernel"] = self._async_kernel
                engine_kwargs["repository_runtime"] = self.repository_runtime
                engine_kwargs["runtime_dependency_catalog"] = (
                    self._runtime_dependency_catalog
                )
                engine_kwargs["browser_host"] = self._browser_host
                engine_kwargs["hook_lifecycle"] = self.hooks
                engine_kwargs["checkpoint_capture"] = self.checkpoint_capture
            engine = self.engine_factory(
                self.store,
                lease.client,
                self.notify,
                self.request_approval,
                self.shell_available(),
                **engine_kwargs,
            )
            if isinstance(engine, RuntimeEngine):
                engine.terminalize_cancel = False
                engine.on_shell_manager = self._register_shell_manager
            engine.run(run_id, cancellation)
        except RuntimeCancelled:
            with self.lock:
                handle.state = RunWorkerState.CANCELING
        except Exception:
            if cancellation.is_set():
                with self.lock:
                    handle.state = RunWorkerState.CANCELING
            else:
                self._fail_worker(run_id)
        finally:
            try:
                if self.cleanup is not None:
                    self.cleanup()
            finally:
                lease = handle.model_lease
                if lease is not None:
                    lease.close()
            if cancellation.is_set():
                try:
                    mutation = self.store.complete_requested_cancel_committed(run_id)
                    items = {
                        str(item["id"]): item
                        for item in self.store.canceled_items_for_run(run_id)
                    }
                    self.events.publish(mutation, run=mutation.value, items=items)
                except InvalidRunStateError:
                    pass
                except Exception:
                    logger.exception("Run cancellation finalization failed")
            self._settle_long_task(run_id, cancellation.is_set())
            should_schedule = False
            with self.lock:
                handle.state = RunWorkerState.FINISHED
                self._handles.pop(run_id, None)
                try:
                    if self.store.read_run(run_id)["status"] not in ACTIVE_STATUSES:
                        self._run_trace_contexts.pop(run_id, None)
                except Exception:
                    self._run_trace_contexts.pop(run_id, None)
                should_schedule = self.lifecycle is RuntimeLifecycle.RUNNING
            if handle.resource is not None:
                handle.resource.close()
            if should_schedule:
                self.schedule_next()
                if self.on_session_idle is not None:
                    self.on_session_idle()

    def _fail_worker(self, run_id: str) -> None:
        try:
            logger.exception("Run worker failed")
            run = self.store.read_run(run_id)
            if run["status"] in {
                "running",
                "waiting_approval",
                "waiting_input", "waiting_agents",
                "finalizing",
            }:
                mutation = self.store.fail_run_committed(run_id, "INTERNAL_ERROR")
                items = {
                    str(item["id"]): item
                    for item in self.store.canceled_items_for_run(run_id)
                }
                self.events.publish(mutation, run=mutation.value, items=items)
        except Exception:
            logger.exception("Run worker cleanup failed")

    def _park_active_worker(self, run_id: str) -> None:
        with self.lock:
            handle = self._handles.get(run_id)
            if (
                handle is None
                or handle.thread is not threading.current_thread()
            ):
                return
            handle.state = RunWorkerState.WAITING_APPROVAL
        self.schedule_next()

    def _record_safe_point(self, run_id: str, safe_point: SafePoint) -> None:
        repository = self.store.long_task_repository()
        if repository.read(run_id) is not None:
            repository.record_safe_point(run_id, safe_point)

    def _settle_long_task(self, run_id: str, canceled: bool) -> None:
        repository = self.store.long_task_repository()
        progress = repository.read(run_id)
        if progress is None or progress.status in {
            LongTaskStatus.COMPLETED,
            LongTaskStatus.CANCELED,
            LongTaskStatus.FAILED,
            LongTaskStatus.INTERRUPTED,
        }:
            return
        try:
            run = self.store.read_run(run_id)
            if run["status"] == "interrupted":
                repository.mark_interrupted(run_id)
            elif canceled and progress.status is LongTaskStatus.CANCEL_REQUESTED:
                repository.mark_canceled(run_id)
            elif (
                run["status"] == "succeeded"
                and progress.status is LongTaskStatus.RUNNING
            ):
                repository.mark_completed(run_id)
            elif run["status"] == "failed":
                repository.mark_interrupted(run_id)
        except Exception:
            logger.exception("Long task settlement failed")
