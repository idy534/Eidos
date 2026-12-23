from __future__ import annotations

from io import StringIO

import pytest
from pydantic import Field, RootModel

import eidos_runtime.protocol.registry as registry_module
from eidos_runtime.protocol.registry import (
    DeferredMethodResult,
    MethodApplicationError,
    MethodErrorMapping,
    MethodRegistration,
    MethodRegistry,
    MethodRegistryError,
    MethodValidationError,
)
from eidos_runtime.domain.collaboration import CollaborationState
from eidos_runtime.memory.contracts import MemoryState
from eidos_runtime.protocol.schemas import ClosedModel
from eidos_runtime.protocol import methods as method_dtos
from eidos_runtime.protocol.input_context import DraftResponse
from eidos_runtime.protocol.planning import PlanResponse
from eidos_runtime.protocol.server import RuntimeServer
from eidos_runtime.protocol.sidebar import SidebarPinsResponse
from eidos_runtime.protocol.queued_runs import QueuedRunChangeResponse
from eidos_runtime.domain.automation import AutomationResponse
from eidos_runtime.domain.agents import AgentCatalogResponse
from eidos_runtime.protocol.collaboration import AgentDefinitionDocument
from eidos_runtime.protocol.channels import ChannelResponse
from eidos_runtime.protocol.remote_connections import RemoteConnectionsResponse
from eidos_runtime.protocol.shell_environment import ShellEnvironmentResponse
from eidos_runtime.protocol.web_search import WebSearchResponse
from eidos_runtime.protocol.personalization import PersonalizationResponse
from eidos_runtime.protocol.guardrails import GuardrailsResponse
from eidos_runtime.protocol.schemas import ProjectDto
from eidos_runtime.domain.goal import GoalView
from eidos_runtime.models.browser import BrowserExtensionTokenResponse
from eidos_runtime.domain.personal import PersonalChanged
from eidos_runtime.domain.teams import TeamView
from eidos_runtime.domain.web_search import WebAccessSettings


class Params(RootModel[dict[str, object]]):
    pass


class Result(RootModel[dict[str, object]]):
    pass


class SessionReadResult(ClosedModel):
    session_id: str = Field(alias="sessionId")


def test_method_registry_validates_params_and_dispatches_typed_handler() -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    def handler(request_id: str, params: Params) -> Result:
        calls.append((request_id, params.root))
        return Result({"sessionId": "s-1"})

    registry = MethodRegistry()
    registry.register(
        MethodRegistration(
            name="session/read",
            request_type=Params,
            response_type=Result,
            handler=handler,
            requires_initialized=True,
        )
    )

    assert registry.dispatch("session/read", "request-1", {"sessionId": "s-1"}) == {
        "sessionId": "s-1"
    }
    assert calls == [("request-1", {"sessionId": "s-1"})]
    assert registry.spec("session/read").requires_initialized is True

    with pytest.raises(MethodValidationError):
        registry.dispatch("session/read", "request-2", ["not-an-object"])


def test_method_registry_rejects_duplicates_and_preserves_unknown_methods() -> None:
    registry = MethodRegistry()
    registration = MethodRegistration(
        name="runtime/health",
        request_type=Params,
        response_type=Result,
        handler=lambda _request_id, _params: Result({}),
    )
    registry.register(registration)

    with pytest.raises(MethodRegistryError, match="duplicate"):
        registry.register(registration)
    assert registry.dispatch("unknown/method", "request-1", {}) is False


def test_method_registry_serializes_a_validated_typed_handler_response() -> None:
    registry = MethodRegistry()
    registry.register(
        MethodRegistration(
            name="session/read",
            request_type=Params,
            response_type=SessionReadResult,
            handler=lambda *_args: SessionReadResult(sessionId="session-1"),
        )
    )

    assert registry.dispatch(
        "session/read", "request-1", {"sessionId": "session-1"}
    ) == {"sessionId": "session-1"}


def test_method_registry_exposes_the_typed_response_for_post_send_lifecycle() -> None:
    result = SessionReadResult(sessionId="session-1")
    registry = MethodRegistry()
    registry.register(MethodRegistration(
        name="session/read",
        request_type=Params,
        response_type=SessionReadResult,
        handler=lambda *_args: result,
    ))

    invocation = registry.invoke(
        "session/read", "request-1", {"sessionId": "session-1"}
    )

    assert invocation is not False
    assert invocation.response is result
    assert invocation.json_result == {"sessionId": "session-1"}


def test_method_registry_preserves_delivery_settlement_and_stable_error_mapping() -> None:
    deliveries: list[bool] = []

    class Handler:
        def __call__(self, _request_id: str, _request: Params) -> SessionReadResult:
            return SessionReadResult(sessionId="session-1")

        def settle_response(self, _response: object, delivered: bool) -> None:
            deliveries.append(delivered)

    registry = MethodRegistry()
    registry.register(MethodRegistration(
        name="session/read",
        request_type=Params,
        response_type=SessionReadResult,
        handler=Handler(),
    ))
    invocation = registry.invoke("session/read", "request-1", {"sessionId": "s-1"})
    assert invocation is not False
    invocation.settle_response(delivered=True)
    assert deliveries == [True]

    registry = MethodRegistry()
    registry.register(MethodRegistration(
        name="session/read",
        request_type=Params,
        response_type=SessionReadResult,
        handler=lambda *_args: (_ for _ in ()).throw(RuntimeError("failure")),
        error_mapper=lambda error: (
            MethodErrorMapping("STABLE_FAILURE")
            if isinstance(error, RuntimeError)
            else None
        ),
    ))
    with pytest.raises(MethodApplicationError) as error:
        registry.invoke("session/read", "request-1", {"sessionId": "s-1"})
    assert error.value.mapping == MethodErrorMapping("STABLE_FAILURE")


def test_method_registry_allows_an_explicitly_typed_deferred_result() -> None:
    registry = MethodRegistry()
    registry.register(MethodRegistration(
        name="plugin/import",
        request_type=Params,
        response_type=Result,
        handler=lambda *_args: DeferredMethodResult(),
    ))

    invocation = registry.invoke("plugin/import", "request-1", {})

    assert invocation is not False
    assert invocation.deferred is True
    assert invocation.response is None
    assert invocation.json_result is None


def test_method_registry_rejects_an_invalid_handler_response() -> None:
    registry = MethodRegistry()
    registry.register(
        MethodRegistration(
            name="session/read",
            request_type=Params,
            response_type=SessionReadResult,
            handler=lambda *_args: object(),
        )
    )

    with pytest.raises(ValueError, match="invalid result for session/read"):
        registry.dispatch("session/read", "request-1", {"sessionId": "session-1"})


def test_production_method_registrations_do_not_use_generic_object_models(
    tmp_path,
) -> None:
    server = RuntimeServer(StringIO(), data_directory=tmp_path / "data")

    assert not hasattr(registry_module, "JsonObjectParams")
    assert not hasattr(registry_module, "JsonObjectResult")
    assert len({registration.request_type for registration in server.method_registry}) == len(
        server.method_registry
    )
    response_type_counts: dict[type[object], int] = {}
    for registration in server.method_registry:
        response_type_counts[registration.response_type] = (
            response_type_counts.get(registration.response_type, 0) + 1
        )
    assert {
        response_type
        for response_type, count in response_type_counts.items()
        if count > 1
    } == {
        CollaborationState,
        DraftResponse,
        PlanResponse,
        MemoryState,
        SidebarPinsResponse,
        QueuedRunChangeResponse,
        AutomationResponse,
        AgentCatalogResponse,
        AgentDefinitionDocument,
        ChannelResponse,
        RemoteConnectionsResponse,
        ShellEnvironmentResponse,
        WebSearchResponse,
        PersonalizationResponse,
        PersonalChanged,
        WebAccessSettings,
        GuardrailsResponse,
        ProjectDto,
        method_dtos.SessionReadResponseDto,
        GoalView,
        TeamView,
        BrowserExtensionTokenResponse,
    }
    assert all(
        not registration.response_type.__pydantic_root_model__
        for registration in server.method_registry
    )


def test_method_responses_validate_nested_business_contracts() -> None:
    session = {
        "id": "session-1",
        "workspaceRoot": "/workspace",
        "taskStatus": "new",
        "createdAt": 1,
        "updatedAt": 1,
    }
    response = method_dtos.SessionListResponseDto.model_validate({
        "items": [session],
    })
    assert response.to_json_value() == {"items": [session]}

    with pytest.raises(ValueError):
        method_dtos.SessionListResponseDto.model_validate({
            "items": [{**session, "taskStatus": "invented"}],
        })
    with pytest.raises(ValueError):
        method_dtos.EventListResponseDto.model_validate({
            "items": [{
                "eventContractVersion": 1,
                "eventId": 9_007_199_254_740_992,
                "eventType": "RUN_UPDATED",
                "occurredAt": 1,
                "payload": {},
            }],
            "hasMore": False,
            "throughEventId": 1,
        })
    with pytest.raises(ValueError):
        method_dtos.PluginListResponseDto.model_validate({
            "plugins": [{
                "schemaVersion": 1,
                "id": "plugin",
                "name": "Plugin",
            }],
        })


def test_lifecycle_and_repository_responses_are_specific_models() -> None:
    assert {
        "run",
        "task",
        "resume_verification",
    } <= set(method_dtos.RunResumeResponseDto.model_fields)
