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


__all__ = [
    "BackgroundTaskListRequest", "BackgroundTaskStopRequest",
    "BackgroundTaskList", "BackgroundTaskSummary", "BackgroundTaskChangedNotice",
]
