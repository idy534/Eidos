from __future__ import annotations

from pydantic import Field

from eidos_runtime.domain.background_tasks import (
    MAX_BACKGROUND_TASK_PAGE,
    BackgroundTaskChangedNotice,
    BackgroundTaskList,
    BackgroundTaskSummary,
)
from eidos_runtime.models.base import EidosFrozenStrictModel


class BackgroundTaskListRequest(EidosFrozenStrictModel):
    session_id: str = Field(min_length=1, max_length=128)
    cursor: str | None = Field(default=None, min_length=1, max_length=64)
    limit: int = Field(default=MAX_BACKGROUND_TASK_PAGE, ge=1, le=MAX_BACKGROUND_TASK_PAGE)


class BackgroundTaskStopRequest(EidosFrozenStrictModel):
    run_id: str = Field(min_length=1, max_length=128)
    tool_call_id: str = Field(min_length=1, max_length=128)


class BackgroundTaskPromoteRequest(EidosFrozenStrictModel):
    """Move a command the Run is still waiting for into the background."""

    run_id: str = Field(min_length=1, max_length=128)
    tool_call_id: str = Field(min_length=1, max_length=128)


class BackgroundTaskPromoteResult(EidosFrozenStrictModel):
    # False when the wait already ended, for example because the command exited.
    moved: bool


__all__ = [
    "BackgroundTaskListRequest", "BackgroundTaskStopRequest",
    "BackgroundTaskPromoteRequest", "BackgroundTaskPromoteResult",
    "BackgroundTaskList", "BackgroundTaskSummary", "BackgroundTaskChangedNotice",
]
