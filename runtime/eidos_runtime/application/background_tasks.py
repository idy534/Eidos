"""Desktop reads and stops background Shell commands."""
from __future__ import annotations

from collections.abc import Callable

from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.db.database import CommittedMutation
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.background_tasks import BackgroundTaskList, BackgroundTaskSummary
from eidos_runtime.persistence.background_tasks import BackgroundTaskNotFound, BackgroundTaskRepository
from eidos_runtime.protocol.background_tasks import (
    BackgroundTaskListRequest,
    BackgroundTaskPromoteRequest,
    BackgroundTaskPromoteResult,
    BackgroundTaskStopRequest,
)


class BackgroundTaskApplication:
    def __init__(
        self,
        store: SessionStore,
        *,
        stop_command: Callable[[str, str], bool],
        publish: Callable[[CommittedMutation[None]], object],
        release_command: Callable[[str, str], bool] | None = None,
    ) -> None:
        self.repository = BackgroundTaskRepository(store.database)
        self.stop_command = stop_command
        self.publish = publish
        self.release_command = release_command

    def list(self, request: BackgroundTaskListRequest) -> BackgroundTaskList:
        try:
            return self.repository.list_session(request.session_id, cursor=request.cursor, limit=request.limit)
        except ValueError as error:
            raise ApplicationError("INVALID_PARAMS", "invalid cursor") from error

    def stop(self, request: BackgroundTaskStopRequest) -> BackgroundTaskSummary:
        """Stop one command for the user. The Run keeps working; repeating is harmless."""
        try:
            run_id, _session_id, shell_session_id = self.repository.owner(request.tool_call_id)
        except BackgroundTaskNotFound as error:
            raise ApplicationError("RESOURCE_NOT_FOUND", "background task not found") from error
        if run_id != request.run_id:
            raise ApplicationError("RESOURCE_NOT_FOUND", "background task not found")
        if shell_session_id is not None:
            # Record the stopper first so the delivered result already says
            # the user stopped it. A command no live Worker owns cannot be
            # stopped here; Runtime recovery records its unknown result.
            mutation = self.repository.mark_stopped(run_id, request.tool_call_id, "user")
            if self.stop_command(run_id, shell_session_id):
                self.publish(mutation)
            else:
                self.publish(self.repository.clear_stopped(run_id, request.tool_call_id, "user"))
        return self.repository.read(request.tool_call_id)

    def promote(self, request: BackgroundTaskPromoteRequest) -> BackgroundTaskPromoteResult:
        """End the foreground wait of a running command; it continues in the background."""
        if not self.repository.is_running_shell_call(request.run_id, request.tool_call_id):
            raise ApplicationError("RESOURCE_NOT_FOUND", "running command not found")
        moved = self.release_command is not None and self.release_command(request.run_id, request.tool_call_id)
        return BackgroundTaskPromoteResult(moved=moved)
