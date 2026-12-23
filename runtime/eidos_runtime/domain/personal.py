"""Personal timeline facts. No second state machine for executing work."""

from typing import Annotated, Literal

from pydantic import Field, model_validator

from eidos_runtime.domain.approval_policy import ApprovalMode
from eidos_runtime.domain.input_reference import InputReferenceId
from eidos_runtime.models.base import EidosFrozenStrictModel as Model


Id = Annotated[str, Field(min_length=1, max_length=128)]
DispatchState = Literal["pending", "replying", "choice", "preparing", "held", "sent", "answered", "failed", "canceled"]


class PersonalRefused(ValueError):
    """A refusal the user can act on. Only the code reaches the window, which has its own text for it."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(message)


class PersonalError(ValueError):
    """Why a message did not finish, in words the chat shows the user."""


class PersonalSend(Model):
    operation_id: Id
    text: str = Field(max_length=32768)
    model_id: str = Field(min_length=1, max_length=256)
    reasoning_selection: Literal["none", "thinking", "low", "medium", "high", "xhigh", "max"] | None = None
    project_id: str | None = Field(default=None, min_length=1, max_length=256)
    reference_ids: list[InputReferenceId] = Field(default_factory=list, max_length=20)
    target_work_id: Id | None = None
    reply_to_entry_id: Id | None = None
    visible_through_seq: int | None = Field(default=None, ge=0, le=9_007_199_254_740_991)
    question_id: Id | None = None
    expected_question_revision: int | None = Field(default=None, ge=1)
    option_id: Id | None = None
    expected_revision: int | None = None
    intent: Literal["auto", "new", "follow", "lookup"] = "auto"
    approval_mode: ApprovalMode = "auto_review"
    full_access_confirmation: Literal["full-access-v1"] | None = None
    execution_mode: Literal["local", "worktree"] = "local"
    base_ref: str | None = Field(default=None, max_length=4096)
    include_local_changes: bool = False
    excerpt: str | None = Field(default=None, max_length=8000)
    source_entry_id: Id | None = None

    @model_validator(mode="after")
    def check(self):
        if any(x is not None for x in (self.question_id, self.expected_question_revision, self.option_id)):
            if not (self.question_id and self.expected_question_revision and self.option_id
                    and self.question_id == self.reply_to_entry_id and self.visible_through_seq is not None):
                raise ValueError("请选择有效的回答")
            if (self.intent != "auto" or self.target_work_id or self.approval_mode == "full_access"
                    or self.excerpt or self.reference_ids or self.execution_mode != "local"):
                raise ValueError("选项不能携带其他要求或授权")
        if not self.text.strip() and not self.reference_ids:
            raise ValueError("消息不能为空")
        if (self.approval_mode == "full_access") != bool(self.full_access_confirmation):
            raise ValueError("完全访问需要明确确认")
        if self.intent in {"follow", "lookup"} and not self.target_work_id:
            raise ValueError("请指定工作")
        if self.intent == "new" and self.target_work_id:
            raise ValueError("新工作不能同时指定已有工作")
        if bool(self.excerpt) != bool(self.source_entry_id):
            raise ValueError("摘录需要明确来源")
        if self.execution_mode == "worktree" and not self.project_id:
            raise ValueError("工作树需要项目")
        return self


class PersonalRead(Model):
    work_before: int | None = Field(default=None, gt=0, le=9_007_199_254_740_991)
    include_files: bool = True
    before: int | None = Field(default=None, gt=0)
    limit: int = Field(default=40, ge=1, le=80)
    work_id: Id | None = None
    view: Literal["chat", "work"] = "chat"


class PersonalResolve(Model):
    operation_id: Id
    message_id: Id
    expected_revision: int
    choice_id: Id
    project_id: str | None = Field(default=None, max_length=256)


class PersonalCancel(Model):
    operation_id: Id
    message_id: Id
    attempt_id: Id


class PersonalSetCompleted(Model):
    operation_id: Id
    work_id: Id
    expected_revision: int
    completed: bool


class PersonalReset(Model):
    operation_id: Id


class PersonalReceipt(Model):
    message_id: str
    seq: int
    received_at: int


class PersonalChanged(Model):
    id: Id


class PersonalReplyDelta(Model):
    message_id: Id
    attempt_id: Id
    offset: int = Field(ge=0)
    text: str


class PersonalChoice(Model):
    id: str
    label: str
    work_id: str | None = None
    run_id: str | None = None


class PersonalFile(Model):
    path: str
    title: str | None = None
    execution_root: str
    version: str
    size_bytes: int
    item_id: str
    run_id: str


class PersonalAttachment(Model):
    id: str
    kind: str
    label: str
    path: str | None = None
    mime_type: str | None = None


class PersonalApproval(Model):
    id: str
    work_id: str
    work_title: str
    session_id: str
    run_id: str
    status: str
    kind: str
    title: str
    detail: str | None = None
    command: str | None = None
    created_at: int
    decided_at: int | None = None


class PersonalWork(Model):
    id: str
    session_id: str
    title: str
    project_id: str | None = None
    project: str | None = None
    location: str
    revision: int
    status: str
    run_id: str | None = None
    updated_at: int
    approval_mode: ApprovalMode
    model_id: str | None = None
    completed: bool
    needs_check: bool
    worktree: bool
    pending_input: bool = False
    summary: str | None = None
    files: list[PersonalFile]


class PersonalOption(Model):
    id: Id
    label: str


class PersonalQuestion(Model):
    id: Id
    revision: int
    text: str
    options: list[PersonalOption]
    closed: bool
    selected_id: Id | None = None


class PersonalListActivities(Model):
    before: int | None = Field(default=None, gt=0, le=9_007_199_254_740_991)
    limit: int = Field(default=30, ge=1, le=80)
    work_id: Id | None = None


class PersonalReadActivity(Model):
    activity_id: Id
    after: int = Field(default=0, ge=0, le=9_007_199_254_740_991)


class PersonalActivity(Model):
    id: Id
    work_id: Id
    session_id: Id
    title: str
    status: str
    summary: str | None = None
    created_at: int
    updated_at: int
    needs_check: bool


class PersonalActivities(Model):
    items: list[PersonalActivity]
    before: int | None = None


class PersonalStep(Model):
    id: Id
    kind: str
    status: str
    text: str


class PersonalActivityDetail(Model):
    activity: PersonalActivity
    steps: list[PersonalStep]
    files: list[PersonalFile]
    after: int | None = None


class PersonalEntry(Model):
    seq: int
    id: str
    kind: Literal["user", "reply", "result"]
    text: str
    created_at: int
    source_id: str | None = None
    project_id: str | None = None
    work_id: str | None = None
    run_id: str | None = None
    attempt_id: str | None = None
    state: DispatchState | None = None
    revision: int | None = None
    prompt: str | None = None
    choices: list[PersonalChoice] | None = None
    suggestions: list[str] | None = None
    question: PersonalQuestion | None = None
    delivery: str | None = None
    excerpt: str | None = None
    attachments: list[str] | None = None
    attachment_items: list[PersonalAttachment] | None = None
    files: list[PersonalFile] | None = None


class PersonalSnapshot(Model):
    work_before: int | None = None
    entries: list[PersonalEntry]
    works: list[PersonalWork]
    approvals: list[PersonalApproval] = Field(default_factory=list)
    before: int | None = None


class MemoryProposal(Model):
    """A note the user asked to keep or drop. Runtime writes it and words the reply itself."""

    op: Literal["save", "forget"]
    # An M key from the supplied memories. Runtime replaces it with that note's path.
    target: str | None = Field(default=None, max_length=200)
    title: str = Field(default="", max_length=60)
    text: str = Field(default="", max_length=300)


class ReminderProposal(Model):
    """A reminder the user asked for. Runtime saves it as a message-only scheduled task."""

    text: str = Field(min_length=1, max_length=200)
    # One of: a local time with offset for one reminder, or a five-field local cron for a repeating one.
    at: str | None = Field(default=None, max_length=64)
    cron: str | None = Field(default=None, max_length=64)


class ScheduleProposal(Model):
    """A change to one supplied reminder or recurring task. Runtime replaces target with its id."""

    op: Literal["update", "pause", "delete"]
    target: str = Field(min_length=1, max_length=64)
    at: str | None = Field(default=None, max_length=64)
    cron: str | None = Field(default=None, max_length=64)
    text: str | None = Field(default=None, min_length=1, max_length=200)


class RouteProposal(Model):
    action: Literal["answer", "explain", "lookup", "new_work", "follow_up", "stop", "clarify"]
    target: str | None = None
    title: str | None = Field(default=None, max_length=80)
    text: str | None = Field(default=None, max_length=1600)
    needs_project: bool = False
    question: str | None = Field(default=None, max_length=400)
    # Ephemeral keys belong only to the supplied candidate and history views.
    relates_to: str | None = Field(default=None, max_length=32)
    ambiguous_targets: list[str] = Field(default_factory=list, max_length=5)
    options: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(default_factory=list, max_length=5)
    # Adjacent pending text inputs which refine the same new deliverable.
    additional_messages: int = Field(default=0, ge=0, le=4)
    # Optional exact source spans for a compound request. Never synthesized instructions.
    parts: list[str] = Field(default_factory=list, max_length=5)
    # Only for an explicit rename in the current message. Runtime saves it with the reply.
    assistant_name: str | None = Field(default=None, max_length=24)
    preferred_name: str | None = Field(default=None, max_length=100)
    # Only for an explicit remember or forget in the current message.
    memory: MemoryProposal | None = None
    # Only for a reminder the current message asks for.
    reminder: ReminderProposal | None = None
    # A change to one of the supplied schedules.
    schedule: ScheduleProposal | None = None
    # Only with explain: short web search queries for current facts. Runtime searches before answering.
    search: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(default_factory=list, max_length=3)
