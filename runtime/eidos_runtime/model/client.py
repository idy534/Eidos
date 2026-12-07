from __future__ import annotations

from dataclasses import dataclass, field
import threading
from typing import TYPE_CHECKING, Annotated, Callable, Literal, Protocol, Sequence

from pydantic import BaseModel, ConfigDict, Field

from eidos_runtime.file_limits import MAX_PATCH_BYTES
from eidos_runtime.model.response_phase import AssistantMessagePhase, ResponsePhaseSource
from eidos_runtime.model.replay import ModelReasoningPart

if TYPE_CHECKING:
    from eidos_runtime.runtime.resource_registry import ResourceRegistry, RuntimeResource


MAX_FUNCTION_ARGUMENT_BYTES = 64 * 1024
MAX_CUSTOM_TOOL_INPUT_BYTES = MAX_PATCH_BYTES
MAX_TOOL_CALL_ID_BYTES = 256
MAX_TOOL_NAME_BYTES = 256


ModelContextItem = dict[str, object]
ModelReasoningSelection = Literal[
    "none", "thinking", "low", "medium", "high", "xhigh", "max"
]


class _FrozenModel(BaseModel):
    model_config = ConfigDict(
        frozen=True, extra="forbid", strict=True, validate_default=True
    )


class FunctionToolDefinition(_FrozenModel):
    kind: Literal["function"] = "function"
    name: str
    description: str
    parameters_json_schema: dict[str, object]


class CustomToolFormat(_FrozenModel):
    type: Literal["grammar"]
    syntax: Literal["lark"]
    definition: str


class CustomToolDefinition(_FrozenModel):
    kind: Literal["custom"] = "custom"
    name: str
    description: str
    format: CustomToolFormat | None = None


ModelToolDefinitionLike = Annotated[
    FunctionToolDefinition | CustomToolDefinition,
    Field(discriminator="kind"),
]


class FunctionToolPayload(_FrozenModel):
    kind: Literal["function"] = "function"
    arguments: dict[str, object]


class CustomToolPayload(_FrozenModel):
    kind: Literal["custom"] = "custom"
    input: str


ToolPayload = Annotated[
    FunctionToolPayload | CustomToolPayload,
    Field(discriminator="kind"),
]


class ModelToolCall(_FrozenModel):
    provider_call_id: str
    name: str
    payload: ToolPayload
    raw_payload: ToolPayload | None = Field(default=None, exclude=True)
    display_intent: str | None = Field(default=None, exclude=True)

    def __init__(
        self,
        provider_call_id: str,
        name: str,
        payload: ToolPayload | dict[str, object] | None = None,
        *,
        arguments: dict[str, object] | None = None,
        raw_payload: ToolPayload | None = None,
        display_intent: str | None = None,
    ) -> None:
        if payload is None:
            if arguments is None:
                raise TypeError("payload or arguments is required")
            payload = FunctionToolPayload(arguments=arguments)
        elif arguments is not None:
            raise TypeError("payload and arguments are mutually exclusive")
        elif isinstance(payload, dict):
            payload = FunctionToolPayload(arguments=payload)
        super().__init__(
            provider_call_id=provider_call_id,
            name=name,
            payload=payload,
            raw_payload=raw_payload,
            display_intent=display_intent,
        )

    @property
    def arguments(self) -> dict[str, object]:
        if not isinstance(self.payload, FunctionToolPayload):
            raise AttributeError("custom tool calls do not have arguments")
        return self.payload.arguments

    @property
    def payload_kind(self) -> Literal["function", "custom"]:
        return self.payload.kind


class CreditsUsage(_FrozenModel):
    amount: float = Field(ge=0, allow_inf_nan=False)
    source: Literal["request", "session"]
    billable: bool | None = None


class ModelUsage(_FrozenModel):
    input_tokens: int | None = Field(default=None, ge=0)
    output_tokens: int | None = Field(default=None, ge=0)
    cache_read_tokens: int | None = Field(default=None, ge=0)
    cache_write_tokens: int | None = Field(default=None, ge=0)
    details: dict[str, int] = Field(default_factory=dict)
    credits_usage: CreditsUsage | None = Field(default=None, exclude_if=lambda value: value is None)


class ModelResponse(_FrozenModel):
    text: str = ""
    tool_calls: tuple[ModelToolCall, ...] = ()
    reasoning_parts: tuple[ModelReasoningPart, ...] = ()
    wire_api: Literal["chat_completions", "openai_responses", "anthropic_messages", "qoder_sdk"] = "chat_completions"
    phase: AssistantMessagePhase | None = AssistantMessagePhase.UNKNOWN
    phase_source: ResponsePhaseSource = "unknown"
    end_turn: bool | None = None
    usage: ModelUsage | None = None
    provider_name: str | None = None
    resolved_model_name: str | None = None
    finish_reason: str | None = None
    provider_response_id: str | None = None
    response_state: str | None = None
    transport_attempt_count: int = Field(default=0, ge=0)
    transport_retry_count: int = Field(default=0, ge=0)
    last_retry_reason: str | None = None
    last_backoff_seconds: float | None = Field(default=None, ge=0)
    retry_after_applied: bool = False


class ModelRequestFailure(_FrozenModel):
    usage: ModelUsage | None = Field(default=None, exclude_if=lambda value: value is None)
    code: str
    reason: str | None = Field(default=None, min_length=1, max_length=128)
    retryable: bool
    status_code: int | None = None
    retry_after_seconds: float | None = Field(default=None, ge=0)
    provider_name: str | None = None
    had_progress: bool = False
    transport_attempt_count: int = Field(default=0, ge=0)
    transport_retry_count: int = Field(default=0, ge=0)
    last_retry_reason: str | None = None
    last_backoff_seconds: float | None = Field(default=None, ge=0)
    retry_after_applied: bool = False


class ModelRequestError(RuntimeError):
    def __init__(self, failure: ModelRequestFailure) -> None:
        self.failure = failure
        super().__init__(failure.code)


class ModelProfileSnapshot(_FrozenModel):
    schema_version: int = 1
    completion_check_version: Literal[0, 1] = 0  # Legacy persisted snapshots; no runtime assessment.
    provider_id: str
    model_id: str
    remote_model_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    wire_api: Literal[
        "chat_completions",
        "openai_responses",
        "anthropic_messages",
        "qoder_sdk",
    ] = "chat_completions"
    context_window_tokens: int = Field(gt=0)
    max_output_tokens: int = Field(gt=0)
    request_timeout_seconds: float = Field(gt=0)
    supports_tools: bool
    supports_json_schema_output: bool
    supports_reasoning: bool
    reasoning_selection: ModelReasoningSelection | None = None
    supports_images: bool = False
    supports_custom_tools: bool = False
    supports_tool_grammar: bool = False
    retry_max_attempts: int = Field(default=6, ge=1, le=10)
    retry_initial_backoff_seconds: float = Field(default=2.0, ge=0, le=60)
    retry_max_backoff_seconds: float = Field(default=30.0, ge=0, le=300)
    retry_recovery_window_seconds: float = Field(default=180, gt=0, le=3600)
    pydantic_ai_version: str | None = "2.57.0"
    qoder_sdk_version: str | None = Field(default=None, exclude_if=lambda value: value is None)
    qoder_cli_version: str | None = Field(default=None, exclude_if=lambda value: value is None)
    qoder_resource_version: str | None = Field(default=None, exclude_if=lambda value: value is None)
    context_encoding: Literal["text_v1"] | None = Field(default=None, exclude_if=lambda value: value is None)
    account_ref: Literal["default"] | None = Field(default=None, exclude_if=lambda value: value is None)
    connection_fingerprint: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$", exclude_if=lambda value: value is None)


class ModelClient(Protocol):
    @property
    def profile_snapshot(self) -> ModelProfileSnapshot: ...

    def generate_title(
        self, user_input: str, cancel: threading.Event, *, language: str | None = None
    ) -> str: ...

    def complete(
        self,
        context: tuple[ModelContextItem, ...],
        cancel: threading.Event,
        on_text_delta: Callable[[str], None],
        *,
        instructions: str,
        allow_tools: bool = True,
        tool_definitions: tuple[ModelToolDefinitionLike, ...] = (),
        max_output_tokens: int | None = None,
        required_tool: str | None = None,
    ) -> ModelResponse: ...


@dataclass
class ScriptedModel:
    responses: Sequence[ModelResponse]
    generated_title: str = "Fixture task"
    contexts: list[tuple[ModelContextItem, ...]] = field(default_factory=list)
    instructions_history: list[str] = field(default_factory=list)
    allow_tools_history: list[bool] = field(default_factory=list)
    tool_definitions_history: list[tuple[ModelToolDefinitionLike, ...]] = field(
        default_factory=list
    )
    title_inputs: list[str] = field(default_factory=list)
    title_languages: list[str | None] = field(default_factory=list)
    _index: int = 0

    def generate_title(
        self, user_input: str, cancel: threading.Event, *, language: str | None = None
    ) -> str:
        if cancel.is_set():
            return ""
        self.title_inputs.append(user_input)
        self.title_languages.append(language)
        return self.generated_title

    def complete(
        self,
        context: tuple[ModelContextItem, ...],
        cancel: threading.Event,
        on_text_delta: Callable[[str], None],
        *,
        instructions: str,
        allow_tools: bool = True,
        tool_definitions: tuple[ModelToolDefinitionLike, ...] = (),
        max_output_tokens: int | None = None,
        required_tool: str | None = None,
    ) -> ModelResponse:
        if cancel.is_set():
            return ModelResponse()
        self.contexts.append(context)
        self.instructions_history.append(instructions)
        self.allow_tools_history.append(allow_tools)
        self.tool_definitions_history.append(tool_definitions)
        if self._index >= len(self.responses):
            return ModelResponse()
        response = self.responses[self._index]
        self._index += 1
        if response.text:
            on_text_delta(response.text)
        return response


class ModelClientLease:
    def __init__(
        self,
        client: ModelClient,
        release: Callable[[], None] | None = None,
        *,
        resource_registry: ResourceRegistry | None = None,
        owner_id: str = "model",
    ) -> None:
        self.client = client
        self._release = release
        self._lock = threading.Lock()
        self._closed = False
        if resource_registry is not None:
            from eidos_runtime.runtime.resource_registry import RuntimeResourceKind

            self._resource: RuntimeResource | None = resource_registry.register(
                RuntimeResourceKind.MODEL_LEASE,
                owner_id=owner_id,
            )
            self._resource.start()
        else:
            self._resource = None

    @property
    def closed(self) -> bool:
        with self._lock:
            return self._closed

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            release = self._release
            self._release = None
        if release is not None:
            release()
        if self._resource is not None:
            self._resource.close()
