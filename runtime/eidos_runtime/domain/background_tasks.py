"""Background Shell commands that stay owned by the Run that started them."""
from __future__ import annotations

from typing import Literal

from pydantic import Field

from eidos_runtime.models.base import EidosFrozenStrictModel


BackgroundOrigin = Literal["auto", "explicit", "promoted"]
BackgroundStatus = Literal["running", "succeeded", "failed", "stopped", "canceled", "unknown"]
BackgroundDelivery = Literal["pending", "notice", "poll"]
BackgroundStopper = Literal["model", "user"]

MAX_BACKGROUND_TASK_PAGE = 50
BACKGROUND_OUTPUT_PREVIEW_CHARS = 2_048


class BackgroundTaskSummary(EidosFrozenStrictModel):
    tool_call_id: str = Field(min_length=1, max_length=128)
    item_id: str = Field(min_length=1, max_length=128)
    run_id: str = Field(min_length=1, max_length=128)
    display_intent: str | None = Field(default=None, max_length=120)
    command: str = Field(max_length=16 * 1024)
    cwd: str = Field(max_length=4_096)
    transport: Literal["pipe", "pty"]
    origin: BackgroundOrigin
    status: BackgroundStatus
    started_at: int = Field(ge=0)
    ended_at: int | None = Field(default=None, ge=0)
    exit_code: int | None = None
    # The started command exited while processes it started keep running.
    leader_exit_code: int | None = None
    stopped_by: BackgroundStopper | None = None
    # None while the command runs and nothing has been delivered yet.
    delivery: BackgroundDelivery | None = None
    output_preview: str = Field(default="", max_length=BACKGROUND_OUTPUT_PREVIEW_CHARS)
    output_call_id: str = Field(min_length=1, max_length=256)


class BackgroundTaskList(EidosFrozenStrictModel):
    tasks: list[BackgroundTaskSummary] = Field(max_length=MAX_BACKGROUND_TASK_PAGE)
    next_cursor: str | None = Field(default=None, max_length=64)
    running_count: int = Field(ge=0)
    # The Run that answered and keeps its Worker until a command ends.
    waiting_run_id: str | None = Field(default=None, max_length=128)


class BackgroundTaskChangedNotice(EidosFrozenStrictModel):
    session_id: str = Field(min_length=1, max_length=128)
    run_id: str = Field(min_length=1, max_length=128)
    tool_call_id: str | None = Field(default=None, max_length=128)


class BackgroundNotice(EidosFrozenStrictModel):
    """One background command as the model sees it at the end of its context."""

    tool_call_id: str
    shell_session_id: str
    intent: str | None
    command: str
    status: BackgroundStatus
    leader_exited: bool
    leader_exit_code: int | None
    stopped_by: BackgroundStopper | None
    delivered: bool
    started_at: int
    ended_at: int | None
    result_json: str | None
    output_call_id: str
