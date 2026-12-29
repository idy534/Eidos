from __future__ import annotations

from eidos_runtime.protocol import project_workspaces as project_workspace_dtos
from eidos_runtime.protocol import schemas as schema_dtos

from concurrent.futures import Future, ThreadPoolExecutor
import json
import logging
import os
from pathlib import Path
import re
import sys
import threading
import time
from dataclasses import dataclass
from typing import Any, BinaryIO, Callable, TextIO

from pydantic import BaseModel, ValidationError
from eidos_runtime.models.mcp_details import McpToolsRequest, McpToolsResponse
from eidos_runtime.extensions.mcp_details import McpDetails
from eidos_runtime.models.mcp_connections import BuiltinPluginRequest, BuiltinPluginsResponse, McpConnectionRequest, McpConnectionState
from eidos_runtime.application.browser import BrowserApplication
from eidos_runtime.models.browser import (
    BrowserClearRequest,
    BrowserClearResponse,
    BrowserOpenRequest,
    BrowserOpenResponse,
    BrowserCloseRequest,
    BrowserCloseResponse,
    BrowserGrantRevokeRequest,
    BrowserGrantRevokeResponse,
    BrowserStatus,
    BrowserStatusRequest,
    BrowserTargetRequest,
    BrowserTargetResponse,
    BrowserExtensionTokenClearRequest,
    BrowserExtensionTokenRequest,
    BrowserExtensionTokenResponse,
)
from eidos_runtime.domain.hooks import HookActivityPage, HookConfigurationRequest, HookHistoryRequest, HookSourceList

from eidos_runtime import __version__
from eidos_runtime.application.channels import ChannelApplication
from eidos_runtime.application.personal import PersonalApplication
from eidos_runtime.domain.personal import (
    PersonalCancel, PersonalChanged, PersonalRead, PersonalReceipt, PersonalReset, PersonalResolve, PersonalSend,
    PersonalSetCompleted, PersonalSnapshot, PersonalListActivities, PersonalReadActivity,
    PersonalActivities, PersonalActivityDetail,
)
from eidos_runtime.domain.channels import ChannelError
from eidos_runtime.application.shell_environment import ShellEnvironmentApplication
from eidos_runtime.application.remote_connections import RemoteConnectionsApplication
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.protocol.remote_connections import (
    RemoteConnectionAddRequest,
    RemoteConnectionRequest,
    RemoteConnectionTestRequest,
    RemoteConnectionsListRequest,
    RemoteConnectionsResponse,
    RemoteConnectionTestResponse,
)
from eidos_runtime.application.personalization import PersonalizationApplication
from eidos_runtime.persistence.browser_grants import BrowserGrantRepository
from eidos_runtime.persistence.personalization import PersonalizationRepository
from eidos_runtime.protocol.personalization import PersonalizationReadRequest, PersonalizationSaveRequest, PersonalizationResponse
from eidos_runtime.persistence.shell_environment import ShellEnvironmentRepository
from eidos_runtime.protocol.shell_environment import ShellEnvironmentReadRequest, ShellEnvironmentRefreshRequest, ShellEnvironmentSaveRequest, ShellEnvironmentResponse
from eidos_runtime.application.guardrails import GuardrailsApplication
from eidos_runtime.persistence.guardrails import GuardrailSettingsRepository
from eidos_runtime.protocol.guardrails import GuardrailsReadRequest, GuardrailsResponse, GuardrailsSaveRequest
from eidos_runtime.application.web_search import WebSearchApplication
from eidos_runtime.infrastructure.secret_files import SecretFiles
from eidos_runtime.persistence.web_search import WebSearchRepository
from eidos_runtime.domain.web_search import WebAccessSettings
from eidos_runtime.protocol.web_search import WebAccessReadRequest, WebAccessSaveRequest, WebSearchReadRequest, WebSearchSaveRequest, WebSearchResponse
from eidos_runtime.protocol.channels import ChannelReadRequest, ChannelSaveRequest, ChannelResponse
from eidos_runtime.infrastructure.channel_secrets import ChannelSecrets
from eidos_runtime.persistence.channels import ChannelRepository
from eidos_runtime.runtime.channel_service import ChannelService
from eidos_runtime.application.errors import (
    ApplicationError,
    ApplicationInvalidParamsError,
)
from eidos_runtime.application.approvals import (
    ApprovalApplication,
    ApprovalDecision as ApplicationApprovalDecision,
)
from eidos_runtime.application.context import ContextApplication
from eidos_runtime.domain.context_management import ContextDetails, ContextCompactionRecord
from eidos_runtime.persistence.context_management import ContextManagementRepository
from eidos_runtime.application.extensions import (
    DeferredPluginImport,
    ExtensionApplication,
    PluginImportCompleted,
    PluginImportFailure,
)
from eidos_runtime.application.models import ModelApplication
from eidos_runtime.model.discovery import CustomProviderRequest, CustomProviderResult, discover_custom_models
from eidos_runtime.application.projects import ProjectApplication
from eidos_runtime.application.search import SearchApplication
from eidos_runtime.persistence.search import SearchRepository
from eidos_runtime.protocol import search as search_dtos
from eidos_runtime.db.repositories.sessions import SessionRepository
from eidos_runtime.application.sidebar import SidebarApplication
from eidos_runtime.application.queued_runs import QueuedRunApplication
from eidos_runtime.application.automations import AutomationApplication
from eidos_runtime.application.goals import GoalApplication
from eidos_runtime.domain.goal import GoalError, GoalView
from eidos_runtime.persistence.goals import GoalRepository
from eidos_runtime.protocol.goals import GoalClearRequest, GoalGetRequest, GoalRequest, GoalUpdateRequest
from eidos_runtime.application.background_tasks import BackgroundTaskApplication
from eidos_runtime.protocol.background_tasks import (
    BackgroundTaskList, BackgroundTaskListRequest, BackgroundTaskPromoteRequest, BackgroundTaskPromoteResult,
    BackgroundTaskStopRequest, BackgroundTaskSummary,
)
from eidos_runtime.domain.automation import AutomationError, AutomationResponse
from eidos_runtime.protocol.automations import AutomationExecuteRequest, AutomationHistoryRequest, AutomationRunNowRequest, AutomationRefreshRequest
from eidos_runtime.runtime.automation_scheduler import AutomationScheduler
from eidos_runtime.persistence.queued_runs import QueuedRunRepository
from eidos_runtime.protocol import queued_runs as queued_run_dtos
from eidos_runtime.persistence.sidebar import SidebarRepository
from eidos_runtime.protocol import sidebar as sidebar_dtos
from eidos_runtime.application.runs import RunApplication, RunStartOutcome
from eidos_runtime.application.repository import (
    RepositoryApplicationFactory,
    RepositoryWatcherShutdownError,
    RepositoryWorkspaceRuntime,
)
from eidos_runtime.application.review import ReviewApplication
from eidos_runtime.application.checkpoints import CheckpointApplication
from eidos_runtime.application.session_lifecycle import SessionLifecycleCoordinator
from eidos_runtime.application.session_fork import SessionForkApplication
from eidos_runtime.persistence.session_history import SessionHistoryRepository
from eidos_runtime.protocol.session_fork import SessionForkRequest, SessionForkResponse

from eidos_runtime.application.sessions import (
    DeferredGitFetch,
    DeferredGitPull,
    DeferredGitPush,
    SessionApplication,
    clean_session_title,
)
from eidos_runtime.application.worktree_retention import WorktreeRetentionService
from eidos_runtime.application.workspace import WorkspaceExplorerApplication
from eidos_runtime.application.task_lifecycle import (
    LifecycleAction,
    LifecycleResult,
    TaskLifecycleApplication,
)
from eidos_runtime.model.client import (
    ModelClient,
    ModelClientLease,
    ModelResponse,
    ModelToolCall,
    ScriptedModel,
)
from eidos_runtime.model.config import (
    MODEL_CATALOG,
    ModelConfig,
    ModelConfigError,
    ModelConfigStore,
)
from eidos_runtime.application.memory import MEMORY_METHODS, MemoryApplication
from eidos_runtime.db.maintenance import StorageMaintenance
from eidos_runtime.infrastructure.browser_host import BrowserHost
from eidos_runtime.runtime.browser_launch import resolve_browser_launch
from eidos_runtime.telemetry.tracing import record_current_exception, start_span, startup_phase
from eidos_runtime.telemetry.logging import configure_stderr_logging
from eidos_runtime.model.gateway import ModelGateway
from eidos_runtime.domain.long_task import LongTaskProgress
from eidos_runtime.git.commit_message import CommitMessageDraft, describe_draft_files
from eidos_runtime.git.manager import WorktreeManager
from eidos_runtime.persistence.review_comments import ReviewCommentRepository
from eidos_runtime.protocol import methods as method_dtos
from eidos_runtime.protocol import review as review_dtos
from eidos_runtime.protocol.dispatch import (
    APPROVAL_RESPONSE,
    RequestDispatcher,
    SLOW_REQUEST_SECONDS,
    classify_request,
)
from eidos_runtime.protocol.registry import (
    DeferredMethodResult,
    MethodApplicationError,
    MethodErrorMapping,
    MethodRegistration,
    MethodRegistry,
    MethodResultValidationError,
    MethodValidationError,
)
from eidos_runtime.protocol.schemas import (
    ApprovalDecisionDto,
    JsonRpcRequestDto,
    JsonRpcResponse,
)
from eidos_runtime.runtime.supervisor import (
    RunSupervisor,
    RuntimeControlState,
    RuntimeShutdownTimeout,
)
from eidos_runtime.runtime.state_machine import RuntimeLifecycle
from eidos_runtime.runtime.events import RuntimeOutputClosedError
from eidos_runtime.application.qoder import QoderApplication
from eidos_runtime.models.qoder import QoderConnectionRequest, QoderConnectionState
from eidos_runtime.application.managed_resources import ManagedResourceApplication
from eidos_runtime.models.managed_resources import (
    ResourceCleanupRequest, ResourceCleanupResponse,
    ResourceStatusRequest, ResourceStatus, ResourceRetryRequest, ResourceRetryResponse,
)
from eidos_runtime.runtime.resource_registry import ResourceRegistryError
from eidos_runtime.runtime.async_kernel import (
    AsyncKernelCloseError,
    RuntimeAsyncKernel,
)
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.runtime.runtime_dependencies import (
    RuntimeDependencyCatalog,
    RuntimeDependencyCatalogError,
    discover_runtime_dependency_catalog,
)
from eidos_runtime.model.prompts import (
    COMMIT_MESSAGE_PROMPT,
    COMMIT_MESSAGE_SYSTEM_INSTRUCTIONS,
)
from eidos_runtime.sandbox.sensitive import (
    SensitiveContentDenied,
    SensitiveScanError,
    SensitiveScanner,
)
from eidos_runtime.sandbox.seatbelt import (
    run_seatbelt_self_test,
)
from eidos_runtime.sandbox.windows_mxc import MxcSelfTestResult, run_mxc_self_test
from eidos_runtime.db.storage import (
    ResourceNotFoundError,
    SessionStore,
    StorageError,
)
from eidos_runtime.domain.input_reference import InputSnapshot
from eidos_runtime.application.input_context import InputContextApplication
from eidos_runtime.application.agent_catalog import AgentCatalog
from eidos_runtime.application.agent_definitions import AgentDefinitionsApplication
from eidos_runtime.protocol.collaboration import (AgentDefinitionReadRequest, AgentDefinitionSaveRequest, AgentDefinitionRemoveRequest, AgentDefinitionDocument)
from eidos_runtime.domain.agents import AgentCatalogResponse
from eidos_runtime.application.planning import PlanningApplication
from eidos_runtime.protocol import planning as planning_dtos
from eidos_runtime.protocol.collaboration import AgentCatalogRequest, AgentChangesRequest, AgentDiscardWorkspaceRequest, AgentMessageFromUserRequest, AgentReadRequest, AgentStopRequest
from eidos_runtime.domain.collaboration import AgentChanges, ReviewAgentChanges
from eidos_runtime.persistence.teams import USER_ACTOR
from eidos_runtime.protocol import teams as team_dtos
from eidos_runtime.domain.collaboration import CollaborationState
from eidos_runtime.protocol import input_context as input_dtos
from eidos_runtime.extensions.plugins import PluginCatalog
from eidos_runtime.extensions.skill_management import SkillManagement
from eidos_runtime.extensions.skills import (
    SkillCatalog,
    SkillReadError,
    deploy_system_skills,
)
from eidos_runtime.i18n import Language, set_interface_language, speaking, t


MAX_MESSAGE_BYTES = 1024 * 1024
MAX_REQUEST_ID_BYTES = 128
PROTOCOL_VERSION = 1
CLIENT_REQUEST_ID = re.compile(r"client-[A-Za-z0-9._-]+")
TITLE_TIMEOUT_SECONDS = 10.0
COMMIT_MESSAGE_TIMEOUT_SECONDS = 20.0
COMMIT_MESSAGE_MAX_OUTPUT_TOKENS = 4096

logger = logging.getLogger("eidos.runtime")


def response(request_id: str, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def protocol_error(request_id: str | None, code: int, message: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }


def business_error(request_id: str, code: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {
            "code": -32000,
            "message": "Request failed",
            "data": {"code": code, "retryable": False},
        },
    }


def write_message(output: TextIO, message: dict[str, Any]) -> None:
    if "id" in message and ("result" in message or "error" in message):
        message = JsonRpcResponse.model_validate(message).to_json_value()
    serialized = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > MAX_MESSAGE_BYTES:
        if "id" not in message:
            raise ValueError("outbound protocol notification exceeds 1 MiB")
        message = business_error(message["id"], "RESPONSE_TOO_LARGE")
        serialized = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    output.write(serialized)
    output.write("\n")
    output.flush()


def read_bounded_line(input_stream: BinaryIO) -> tuple[bytes, bool]:
    line = input_stream.readline(MAX_MESSAGE_BYTES + 2)
    if not line:
        return b"", False
    if len(line) <= MAX_MESSAGE_BYTES + 1:
        return line, False

    while line and not line.endswith(b"\n"):
        line = input_stream.readline(MAX_MESSAGE_BYTES + 2)
    return b"", True


def valid_request_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and CLIENT_REQUEST_ID.fullmatch(value) is not None
        and len(value) <= MAX_REQUEST_ID_BYTES
    )


def valid_initialize_params(params: object) -> bool:
    if not isinstance(params, dict) or set(params) - {"language"} != {"client", "protocolVersion"}:
        return False
    if params.get("language", "en") not in ("zh-CN", "en"):
        return False
    client = params.get("client")
    return (
        isinstance(client, dict)
        and set(client) == {"name", "version"}
        and isinstance(client.get("name"), str)
        and bool(client["name"])
        and isinstance(client.get("version"), str)
        and bool(client["version"])
        and isinstance(params.get("protocolVersion"), int)
    )


# Stable Desktop codes for team rejections; the detailed reason stays in Runtime logs.
_TEAM_ERROR_CODES = {
    "team_operation_conflict": "OPERATION_ID_REUSED",
    "member_has_unintegrated_changes": "TEAM_MEMBER_HAS_CHANGES",
    "agent_still_running": "TEAM_MEMBER_RUNNING",
    "team_proposal_inactive": "TEAM_PROPOSAL_INACTIVE",
    "team_proposal_not_found": "TEAM_PROPOSAL_INACTIVE",
    "team_not_active": "TEAM_NOT_ACTIVE",
    "team_not_found": "TEAM_NOT_ACTIVE",
    "team_task_state_conflict": "TEAM_TASK_CONFLICT",
    "team_task_version_conflict": "TEAM_TASK_CONFLICT",
    "team_task_blocked": "TEAM_TASK_CONFLICT",
    "agent_worktree_unavailable": "TEAM_WORKSPACE_UNAVAILABLE",
    "agent_workspace_shared": "TEAM_WORKSPACE_UNAVAILABLE",
}


def _application_error_mapping(error: Exception) -> MethodErrorMapping | None:
    """Map only stable application failures at the protocol boundary."""
    if isinstance(error, (AutomationError, GoalError)):
        if error.code == "invalid_arguments":
            return MethodErrorMapping("INVALID_PARAMS")
        return MethodErrorMapping(error.code.upper())

    if isinstance(error, ApplicationInvalidParamsError):
        return MethodErrorMapping(error.code, invalid_params=True)
    if isinstance(error, ApplicationError):
        return MethodErrorMapping(error.code)
    return None


def _application_wire_value(value: object) -> object:
    """Project a typed application result without constructing an envelope."""

    to_wire_dict = getattr(value, "to_wire_dict", None)
    if callable(to_wire_dict):
        return to_wire_dict()
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json", by_alias=True)
    return value


class _ApplicationMethodAdapter:
    """Turns one typed Application use case into its declared response DTO."""

    def __init__(
        self,
        handler: Any,
        response_type: type[method_dtos.MethodResultDto],
    ) -> None:
        self._handler = handler
        self._response_type = response_type
        self._run_start_outcomes: dict[int, RunStartOutcome] = {}

    def __call__(self, request_id: str, request: BaseModel) -> BaseModel:
        result = self._handler(request_id, request)
        if isinstance(result, RunStartOutcome):
            response = result.response
            self._run_start_outcomes[id(response)] = result
            return response
        if isinstance(result, self._response_type):
            return result
        return self._response_type.model_validate(_application_wire_value(result))

    def settle_response(self, response: BaseModel, delivered: bool) -> None:
        outcome = self._run_start_outcomes.pop(id(response), None)
        if outcome is None:
            return
        if delivered:
            outcome.mark_response_delivered()
        else:
            outcome.mark_response_failed()


class _DeferredPluginImportAdapter:
    """Schedules a typed Plugin import without a compatibility server handler."""

    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(
        self,
        request_id: str,
        request: method_dtos.PluginImportRequestDto,
    ) -> BaseModel | DeferredMethodResult:
        result = self._server._applications_or_error().extensions.prepare_plugin_import(
            source_path=Path(request.source_path),
            operation_id=request.operation_id,
            request_id=request_id,
        )
        if isinstance(result, PluginImportCompleted):
            return method_dtos.PluginImportResponseDto.model_validate(
                result.plugin.to_wire_dict()
            )
        if not isinstance(result, DeferredPluginImport):
            raise ApplicationError("INTERNAL_ERROR", "unexpected plugin import result")
        scheduled = self._server.supervisor.start_managed_task(
            "plugin-import",
            lambda cancel: self._complete(request_id, result, cancel),
            operation_id=result.async_operation_id,
        )
        if not scheduled:
            failure = result.cancel_before_start()
            raise ApplicationError(failure.code)
        return DeferredMethodResult()

    def _complete(
        self,
        request_id: str,
        deferred: DeferredPluginImport,
        cancel: threading.Event,
    ) -> None:
        result = deferred.run(cancel)
        if isinstance(result, PluginImportCompleted):
            response_dto = method_dtos.PluginImportResponseDto.model_validate(
                result.plugin.to_wire_dict()
            )
            self._server.send(response(request_id, response_dto.to_json_value()))
            return
        if isinstance(result, PluginImportFailure):
            self._server.send(business_error(request_id, result.code))
            return
        self._server.send(business_error(request_id, "INTERNAL_ERROR"))


class _DeferredGitFetchAdapter:
    """Schedules Remote Git without blocking the JSON-RPC input loop."""

    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(
        self,
        request_id: str,
        request: method_dtos.SessionGitFetchRequestDto,
    ) -> BaseModel | DeferredMethodResult:
        result = self._server._applications_or_error().sessions.for_git_request(request).prepare_git_fetch(
            request, request_id=request_id
        )
        if isinstance(result, method_dtos.SessionGitFetchResponseDto):
            return result
        if not isinstance(result, DeferredGitFetch):
            raise ApplicationError("INTERNAL_ERROR")
        scheduled = self._server.supervisor.start_managed_task(
            "git-fetch",
            lambda cancel: self._complete(request_id, result, cancel),
            operation_id=result.async_operation_id,
        )
        if not scheduled:
            result.cancel_before_start()
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()

    def _complete(
        self,
        request_id: str,
        deferred: DeferredGitFetch,
        cancel: threading.Event,
    ) -> None:
        try:
            result = deferred.run(cancel)
        except ApplicationError as error:
            self._server.send(business_error(request_id, error.code))
            return
        except Exception:
            logger.exception("Deferred Git Fetch failed")
            self._server.send(business_error(request_id, "INTERNAL_ERROR"))
            return
        self._server.send(response(request_id, result.to_json_value()))


class _DeferredGitPullAdapter:
    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(
        self,
        request_id: str,
        request: method_dtos.SessionGitPullRequestDto,
    ) -> BaseModel | DeferredMethodResult:
        result = self._server._applications_or_error().sessions.for_git_request(request).prepare_git_pull(
            request, request_id=request_id
        )
        if isinstance(result, method_dtos.SessionGitPullResponseDto):
            return result
        if not isinstance(result, DeferredGitPull):
            raise ApplicationError("INTERNAL_ERROR")
        scheduled = self._server.supervisor.start_managed_task(
            "git-pull",
            lambda cancel: self._complete(request_id, result, cancel),
            operation_id=result.async_operation_id,
        )
        if not scheduled:
            result.cancel_before_start()
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()

    def _complete(
        self,
        request_id: str,
        deferred: DeferredGitPull,
        cancel: threading.Event,
    ) -> None:
        try:
            result = deferred.run(cancel)
        except ApplicationError as error:
            self._server.send(business_error(request_id, error.code))
            return
        except Exception:
            logger.exception("Deferred Git Pull failed")
            self._server.send(business_error(request_id, "INTERNAL_ERROR"))
            return
        self._server.send(response(request_id, result.to_json_value()))


class _DeferredGitPushAdapter:
    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(
        self,
        request_id: str,
        request: method_dtos.SessionGitPushRequestDto,
    ) -> BaseModel | DeferredMethodResult:
        result = self._server._applications_or_error().sessions.for_git_request(request).prepare_git_push(
            request, request_id=request_id
        )
        if isinstance(result, method_dtos.SessionGitPushResponseDto):
            return result
        if not isinstance(result, DeferredGitPush):
            raise ApplicationError("INTERNAL_ERROR")
        scheduled = self._server.supervisor.start_managed_task(
            "git-push",
            lambda cancel: self._complete(request_id, result, cancel),
            operation_id=result.async_operation_id,
        )
        if not scheduled:
            result.cancel_before_start()
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()

    def _complete(
        self,
        request_id: str,
        deferred: DeferredGitPush,
        cancel: threading.Event,
    ) -> None:
        try:
            result = deferred.run(cancel)
        except ApplicationError as error:
            self._server.send(business_error(request_id, error.code))
            return
        except Exception:
            logger.exception("Deferred Git Push failed")
            self._server.send(business_error(request_id, "INTERNAL_ERROR"))
            return
        self._server.send(response(request_id, result.to_json_value()))


class _McpToolsAdapter:
    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(self, request_id: str, request: McpToolsRequest) -> DeferredMethodResult:
        application = self._server._applications_or_error().extensions

        def run(cancel: threading.Event) -> None:
            try:
                result = application.read_mcp_tools(request, cancel)
                payload = McpToolsResponse.model_validate(result).to_wire_dict()
                self._server.send(response(request_id, payload))
            except ApplicationError as error:
                self._server.send(business_error(request_id, error.code))
            except Exception:
                # Do not log server-supplied descriptions, credentials or exceptions.
                self._server.send(business_error(request_id, "MCP_DISCOVERY_FAILED"))

        if not self._server.supervisor.start_managed_task("mcp-tools", run):
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()


class _BrowserTaskAdapter:
    """Reply from a managed task so the single request loop never waits on Chrome.

    Chrome start and stop take seconds, and status waits for the host lock
    that a starting Chrome holds and rechecks the browser resource files.
    """

    def __init__(
        self,
        server: "RuntimeServer",
        action: Callable[[BrowserApplication, BaseModel], BaseModel],
        *,
        inline_when_draining: bool = False,
    ) -> None:
        self._server = server
        self._action = action
        self._inline_when_draining = inline_when_draining

    def __call__(self, request_id: str, request: BaseModel) -> BaseModel | DeferredMethodResult:
        application = self._server._browser_application()

        def run(_cancel: threading.Event) -> None:
            try:
                self._server.send(response(request_id, self._action(application, request).to_wire_dict(exclude_none=True)))
            except Exception:
                logger.warning("Browser operation failed")
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))

        if not self._server.supervisor.start_managed_task("browser-operation", run):
            if self._inline_when_draining:
                return self._action(application, request)
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()


class _CustomProviderAdapter:
    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(self, request_id: str, request: CustomProviderRequest) -> DeferredMethodResult:
        base_url, api_key = self._server._applications_or_error().models.discovery_credentials(request)

        def run(cancel: threading.Event) -> None:
            try:
                result = self._server._required_async_kernel().call(discover_custom_models, base_url, api_key, cancel)
                payload = CustomProviderResult.model_validate(result).to_wire_dict(exclude_none=True)
                self._server.send(response(request_id, payload))
            except Exception:
                # Never log a request or third-party exception containing a credential.
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))

        if not self._server.supervisor.start_managed_task("custom-provider-models", run):
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()


class _RemoteConnectionTestAdapter:
    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(self, request_id: str, request: RemoteConnectionTestRequest) -> DeferredMethodResult:
        application = self._server._remote_connections_application()

        def complete(cancel: threading.Event) -> None:
            try:
                result = application.test(request, cancel)
            except ApplicationError as error:
                self._server.send(business_error(request_id, error.code))
                return
            except Exception:
                logger.warning("SSH connection test failed")
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))
                return
            self._server.send(response(request_id, result.to_json_value()))

        if not self._server.supervisor.start_managed_task("ssh-connection-test", complete):
            raise ApplicationError("RUNTIME_DRAINING")
        return DeferredMethodResult()


class _DeferredGitCommitMessageAdapter:
    """Run commit message generation, which may wait on a model, off the input loop."""

    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(
        self,
        request_id: str,
        request: method_dtos.SessionGitSuggestCommitMessageRequestDto,
    ) -> DeferredMethodResult:
        def complete(cancel: threading.Event) -> None:
            try:
                application = self._server._applications_or_error().sessions
                result = application.for_git_request(request).git_suggest_commit_message(
                    request, cancel
                )
            except ApplicationError as error:
                self._server.send(business_error(request_id, error.code))
                return
            except Exception:
                logger.exception("Commit message suggestion failed")
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))
                return
            self._server.send(response(request_id, result.to_json_value()))

        if not self._server.supervisor.start_managed_task("git-commit-message", complete):
            raise ApplicationError("RUNTIME_DRAINING", "runtime is draining")
        return DeferredMethodResult()


class _DeferredGitObserveAdapter:
    """Offload read-only Git observes from the JSON-RPC input loop.

    Slow `git status/diff/context` must not head-of-line block cheap reads
    such as `session/read` or `model/presets`. The input loop only validates
    the request and schedules a supervisor managed task; the background task
    sends the response later via the thread-safe `RuntimeServer.send`.
    """

    def __init__(
        self,
        server: "RuntimeServer",
        kind: str,
        method_name: str,
    ) -> None:
        self._server = server
        self._kind = kind
        self._method_name = method_name

    def __call__(
        self, request_id: str, request: BaseModel
    ) -> BaseModel | DeferredMethodResult:
        def method(value):
            application = self._server._applications_or_error().sessions
            if not isinstance(value, method_dtos.GitContextRequestDto):
                application = application.for_git_request(value)
            return getattr(application, self._method_name)(value)

        def _run(_cancel: threading.Event) -> None:
            try:
                result = method(request)
            except ApplicationError as error:
                self._server.send(business_error(request_id, error.code))
                return
            except Exception:
                logger.exception("Deferred Git observe failed: %s", self._kind)
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))
                return
            try:
                to_wire = getattr(result, "to_json_value", None)
                payload = (
                    to_wire()
                    if callable(to_wire)
                    else result.model_dump(mode="json", by_alias=True)
                )
            except Exception:
                logger.exception(
                    "Deferred Git observe serialization failed: %s", self._kind
                )
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))
                return
            self._server.send(response(request_id, payload))

        scheduled = self._server.supervisor.start_managed_task(self._kind, _run)
        if not scheduled:
            # Draining/reconfiguring: preserve current read availability by
            # falling back to synchronous execution on the input loop.
            return method(request)
        return DeferredMethodResult()


class _DeferredSessionForkAdapter:
    """Keep history capture and Git IO off the protocol input loop."""

    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def __call__(self, request_id: str, request: SessionForkRequest) -> DeferredMethodResult:
        application = self._server._applications_or_error().session_forks

        def complete(cancel: threading.Event) -> None:
            try:
                result = application.fork(request, cancel)
            except ApplicationError as error:
                self._server.send(business_error(request_id, error.code))
                return
            except Exception:
                logger.exception("Conversation fork failed")
                self._server.send(business_error(request_id, "INTERNAL_ERROR"))
                return
            self._server.send(response(request_id, result.to_json_value()))

        if not self._server.supervisor.start_managed_task("session-fork", complete):
            raise ApplicationError("RUNTIME_DRAINING", "runtime is draining")
        return DeferredMethodResult()


@dataclass(frozen=True)
class _RuntimeApplications:
    search: SearchApplication
    queued_runs: QueuedRunApplication
    sidebar: SidebarApplication
    projects: ProjectApplication
    sessions: SessionApplication
    session_forks: SessionForkApplication
    runs: RunApplication
    approvals: ApprovalApplication
    models: ModelApplication
    extensions: ExtensionApplication
    repository_factory: RepositoryApplicationFactory
    repository_runtime: RepositoryWorkspaceRuntime
    context: ContextApplication
    task_lifecycle: TaskLifecycleApplication
    workspace: WorkspaceExplorerApplication
    review: ReviewApplication
    checkpoints: CheckpointApplication


class _ServerRunEnvironment:
    """Narrow non-durable Run collaborators owned by RuntimeServer."""

    def __init__(self, server: "RuntimeServer") -> None:
        self._server = server

    def validate_input_selections(self, snapshots: list[InputSnapshot], session_id: str | None = None) -> None:
        try:
            self._server._input_application().validate_selections(snapshots, session_id)
        except ValueError as error:
            raise ApplicationError("INVALID_STATE", "引用扩展不可用，请重新选择。") from error

    def model_is_configured(self) -> bool:
        return (
            self._server.model is not None
            or bool(self._server.model_config.list())
        )

    def model_config(self, model_id: str) -> ModelConfig | None:
        return self._server.model_config.get(model_id)

    def model_for(self, model_id: str) -> ModelClient | None:
        return self._server.model

    def freeze_model_config(self, run_id: str, config: ModelConfig) -> None:
        self._server._freeze_model_config(run_id, config)

    def discard_model_config(self, run_id: str) -> None:
        self._server._discard_model_config(run_id)

    def extension_snapshot(self, workspace: Path | None = None) -> dict[str, object] | None:
        if self._server.plugins is None:
            return None
        return SkillCatalog(self._server.plugins).extension_snapshot(workspace)

    def schedule_title_generation(
        self, session_id: str, user_input: str, model_id: str, run_id: str
    ) -> None:
        self._server._schedule_title_generation(session_id, user_input, model_id, run_id)


class _ServerApprovalRuntime:
    def __init__(self, supervisor: RunSupervisor) -> None:
        self._supervisor = supervisor

    def submit_approval_response(
        self,
        *,
        request_id: str,
        decision: ApplicationApprovalDecision,
        feedback: str | None,
    ) -> bool:
        return self._supervisor.submit_approval_response(
            request_id=request_id,
            decision=decision.value,
            feedback=feedback,
        )


class _ServerTaskLifecycleRuntime:
    def __init__(self, supervisor: RunSupervisor) -> None:
        self._supervisor = supervisor

    def resume_run(self, run_id: str) -> LifecycleResult:
        progress = self._supervisor.resume_run(run_id)
        return LifecycleResult(
            action=LifecycleAction.RESUME,
            accepted=progress.status.value == "running",
            reason=(
                None
                if progress.status.value == "running"
                else progress.last_verification.outcome.value
                if progress.last_verification is not None
                else progress.status.value
            ),
        )

    def run_status(self, run_id: str) -> LongTaskProgress | None:
        return self._supervisor.run_status(run_id)

    def cancel_run(
        self, run_id: str, *, operation_id: str | None = None
    ) -> LifecycleResult:
        self._supervisor.cancel_run(run_id, operation_id=operation_id)
        return LifecycleResult(action=LifecycleAction.CANCEL, accepted=True)


class RuntimeServer:
    def __init__(
        self,
        output: TextIO,
        data_directory: Path | None = None,
        model: ModelClient | None = None,
    ) -> None:
        self.output = output
        self.initialized = False
        self.shutting_down = False
        self.store = SessionStore(data_directory)
        self.model_config = ModelConfigStore(data_directory)
        self.model = model
        self.model_gateway: ModelGateway | None = None
        self.storage_maintenance: StorageMaintenance | None = None
        self.browser_host: BrowserHost | None = None
        self.personal: PersonalApplication | None = None
        self.channel_service: ChannelService | None = None
        self.automation_scheduler: AutomationScheduler | None = None
        self._frozen_model_configs: dict[str, ModelConfig] = {}
        self._frozen_model_configs_lock = threading.RLock()
        self.async_kernel: RuntimeAsyncKernel | None = None
        self.request_dispatcher: RequestDispatcher | None = None
        self.runtime_dependency_catalog: RuntimeDependencyCatalog | None = None
        self.output_lock = threading.RLock()
        self._storage_log_handler: logging.Handler | None = None
        self.shell_available = False
        self.sensitive: SensitiveScanner | None = None
        self.plugins: PluginCatalog | None = None
        self.worktree_manager: WorktreeManager | None = None
        self._checkpoint_application: CheckpointApplication | None = None
        self.worktree_retention: WorktreeRetentionService | None = None
        self._applications: _RuntimeApplications | None = None
        self.repository_factory = RepositoryApplicationFactory(
            self.store.repository_intelligence_repository
        )
        self.repository_runtime = RepositoryWorkspaceRuntime(
            self.repository_factory
        )
        self.supervisor = RunSupervisor(
            self.store,
            self._model_lease_for_run,
            self.send,
            self._scan_text,
            lambda: self.model is not None or bool(self.model_config.list()),
            lambda: self.shell_available,
            lambda: self.sensitive,
            self._cleanup_extensions,
            repository_runtime=self.repository_runtime,
        )
        self.managed_resources = ManagedResourceApplication(self.supervisor.start_managed_task)
        self.qoder = QoderApplication(lambda: self.managed_resources.manager, self._required_async_kernel,
            lambda: self.store.data_directory, self.supervisor.start_managed_task,
            on_catalog=self.model_config.refresh_qoder_names)
        self.method_registry = self._build_method_registry()

    def dispatch(self, message: object) -> None:
        """Accept one decoded message from the stdio input loop.

        Control methods and malformed messages run inline. Everything else is
        admitted to the request dispatcher so one slow handler cannot block the
        input loop or unrelated requests. Without a running dispatcher (before
        ``initialize`` or after shutdown) requests run inline as before.
        """

        dispatcher = self.request_dispatcher
        request = None
        method = "server-response"
        if dispatcher is not None and isinstance(message, dict):
            if self._is_server_response(message):
                request = APPROVAL_RESPONSE
            elif isinstance(message.get("method"), str) and valid_request_id(message.get("id")):
                method = str(message["method"])
                request = classify_request(method, message.get("params", {}))
        if dispatcher is None or request is None:
            self._process_inline(message)
            return

        def reject() -> None:
            if self._is_server_response(message):
                # An approval decision is the user's answer; apply it rather
                # than drop it when the dispatcher stops before running it.
                self.process_message(message)
                return
            request_id = message.get("id")
            if valid_request_id(request_id):
                self.send(business_error(request_id, "RUNTIME_DRAINING"))

        if not dispatcher.submit(method, request, lambda: self.process_message(message), reject):
            self._process_inline(message)

    def _process_inline(self, message: object) -> None:
        started = time.monotonic()
        self.process_message(message)
        elapsed = time.monotonic() - started
        if elapsed >= SLOW_REQUEST_SECONDS:
            method = message.get("method") if isinstance(message, dict) else None
            logger.warning(
                "rpc_slow method=%s lane=inline queue_ms=0 exec_ms=%.0f",
                method if isinstance(method, str) else "invalid",
                elapsed * 1000,
            )

    def process_message(self, message: object) -> None:
        """Handle one message and turn unexpected failures into INTERNAL_ERROR."""

        method = message.get("method") if isinstance(message, dict) else None
        known_method = isinstance(method, str) and (
            method in {"initialize", "runtime/shutdown", "runtime/health"}
            or self.method_registry.get(method) is not None
        )
        attributes = {"rpc.method": method} if known_method else None
        with start_span("eidos.rpc", attributes=attributes):
            try:
                self.handle(message)
            except Exception as error:
                record_current_exception(error)
                logger.exception("Runtime request failed")
                request_id = message.get("id") if isinstance(message, dict) else None
                if valid_request_id(request_id):
                    self.send(business_error(request_id, "INTERNAL_ERROR"))

    def _start_request_dispatcher(self) -> None:
        kernel = self.async_kernel
        if kernel is None or self.request_dispatcher is not None:
            return
        dispatcher = RequestDispatcher(kernel)
        try:
            dispatcher.start()
        except Exception:
            logger.exception("Request dispatcher unavailable; requests run inline")
            return
        self.request_dispatcher = dispatcher
        self.supervisor.bind_request_drain(self._drain_request_dispatcher)

    def _drain_request_dispatcher(self) -> bool:
        dispatcher = self.request_dispatcher
        if dispatcher is None:
            return True
        self.request_dispatcher = None
        return dispatcher.drain()

    def handle(self, message: object) -> None:
        if not isinstance(message, dict):
            self.send(protocol_error(None, -32600, "Invalid Request"))
            return

        if self._is_server_response(message):
            request_id = message.get("id")
            if not isinstance(request_id, str):
                return
            try:
                decision = ApprovalDecisionDto.model_validate(message.get("result"))
            except ValidationError:
                decision = ApprovalDecisionDto(decision="reject")
            applications = self._applications_or_error()
            if decision.decision == "approve":
                applications.approvals.approve(request_id)
            else:
                applications.approvals.reject(request_id, feedback=decision.feedback)
            return

        try:
            request = JsonRpcRequestDto.model_validate(
                {**message, "params": message.get("params", {})}
            )
        except ValidationError:
            self.send(protocol_error(None, -32600, "Invalid Request"))
            return
        request_id = request.id
        if not valid_request_id(request_id):
            self.send(protocol_error(None, -32600, "Invalid Request"))
            return

        method = request.method
        params = request.params

        if method == "initialize":
            self.initialize(request_id, params)
            return
        if method == "runtime/shutdown":
            self.shutdown(request_id, params)
            return
        if not self.initialized:
            self.send(business_error(request_id, "RUNTIME_NOT_INITIALIZED"))
            return
        if method == "runtime/health":
            if params != {}:
                self.send(protocol_error(request_id, -32602, "Invalid params"))
            else:
                self.send(response(request_id, self.store.health()))
            return
        if self.store.health_state != "ready":
            self.send(business_error(request_id, "STORAGE_HEALTH_ONLY"))
            return
        registration = self.method_registry.get(method)
        if (
            registration is not None
            and self.supervisor.lifecycle is not RuntimeLifecycle.RUNNING
            and not registration.allowed_when_draining
        ):
            self.send(business_error(request_id, "RUNTIME_DRAINING"))
            return
        if (
            registration is not None
            and self.supervisor.control_state is RuntimeControlState.RECONFIGURING
            and not registration.allowed_during_reconfiguration
        ):
            self.send(business_error(request_id, "RUNTIME_RECONFIGURING"))
            return
        try:
            invocation = self.method_registry.invoke(method, request_id, params)
        except MethodValidationError:
            self.send(protocol_error(request_id, -32602, "Invalid params"))
            return
        except MethodApplicationError as error:
            if error.mapping.invalid_params:
                self.send(protocol_error(request_id, -32602, "Invalid params"))
            else:
                self.send(business_error(request_id, error.mapping.code))
            return
        except MethodResultValidationError:
            logger.error("Registered method returned an invalid response: %s", method)
            self.send(business_error(request_id, "INTERNAL_ERROR"))
            return
        if invocation is not False:
            if invocation.deferred:
                return
            assert invocation.json_result is not None
            try:
                self.send(response(request_id, invocation.json_result))
            except BaseException:
                invocation.settle_response(delivered=False)
                raise
            invocation.settle_response(delivered=True)
            return
        self.send(protocol_error(request_id, -32601, "Method not found"))

    def _build_method_registry(self) -> MethodRegistry:
        registry = MethodRegistry()
        handlers: tuple[
            tuple[str, type[BaseModel], type[method_dtos.MethodResultDto], Any], ...
        ] = (
            ("personal/read", PersonalRead, PersonalSnapshot, self._personal_request),
            ("personal/listActivities", PersonalListActivities, PersonalActivities, self._personal_request),
            ("personal/readActivity", PersonalReadActivity, PersonalActivityDetail, self._personal_request),
            ("personal/send", PersonalSend, PersonalReceipt, self._personal_request),
            ("personal/resolve", PersonalResolve, PersonalChanged, self._personal_request),
            ("personal/cancel", PersonalCancel, PersonalChanged, self._personal_request),
            ("personal/setCompleted", PersonalSetCompleted, PersonalChanged, self._personal_request),
            ("personal/reset", PersonalReset, PersonalChanged, self._personal_request),
            ("goal/get", GoalGetRequest, GoalView, lambda _id, request: self._goal_request(request)),
            ("goal/update", GoalUpdateRequest, GoalView, lambda _id, request: self._goal_request(request)),
            ("goal/clear", GoalClearRequest, GoalView, lambda _id, request: self._goal_request(request)),
            ("personalization/read", PersonalizationReadRequest, PersonalizationResponse, lambda _id, _request: self._personalization_application().read()),
            ("personalization/save", PersonalizationSaveRequest, PersonalizationResponse, lambda _id, request: self._personalization_save(request)),
            ("shellEnvironment/read", ShellEnvironmentReadRequest, ShellEnvironmentResponse, lambda _id, _request: self._shell_environment_application().read()),
            ("shellEnvironment/save", ShellEnvironmentSaveRequest, ShellEnvironmentResponse, lambda _id, request: self._shell_environment_save(request)),
            ("shellEnvironment/refresh", ShellEnvironmentRefreshRequest, ShellEnvironmentResponse, lambda _id, _request: self._shell_environment_application().refresh()),
            ("remoteConnections/list", RemoteConnectionsListRequest, RemoteConnectionsResponse,
             lambda _id, _request: self._remote_connections_application().list()),
            ("remoteConnections/add", RemoteConnectionAddRequest, RemoteConnectionsResponse,
             lambda _id, request: self._remote_connections_application().add(request)),
            ("remoteConnections/remove", RemoteConnectionRequest, RemoteConnectionsResponse,
             lambda _id, request: self._remote_connections_application().remove(request)),
            ("interfaceLanguage/set", method_dtos.InterfaceLanguageRequest, method_dtos.InterfaceLanguageResponse,
             lambda _id, request: self._set_interface_language(request.language)),
            ("guardrails/read", GuardrailsReadRequest, GuardrailsResponse, lambda _id, _request: self._guardrails_application().read()),
            ("guardrails/save", GuardrailsSaveRequest, GuardrailsResponse, lambda _id, request: self._guardrails_save(request)),
            ("webAccess/read", WebAccessReadRequest, WebAccessSettings, lambda _id, _request: self._web_search_application().read_access()),
            ("webAccess/save", WebAccessSaveRequest, WebAccessSettings, lambda _id, request: self._web_access_save(request)),
            ("webSearch/read", WebSearchReadRequest, WebSearchResponse, lambda _id, _request: self._web_search_application().read()),
            ("webSearch/save", WebSearchSaveRequest, WebSearchResponse, lambda _id, request: self._web_search_save(request)),
            ("channel/read", ChannelReadRequest, ChannelResponse, lambda _id, request: self._channel_read(request)),
            ("channel/save", ChannelSaveRequest, ChannelResponse, lambda _id, request: self._channel_save(request)),
            (
                "schedule/execute", AutomationExecuteRequest, AutomationResponse,
                lambda _id, request: self._automation_application().execute(request.command,
                    context_session_id=request.context_session_id, operation_id=request.operation_id,
                    full_access_confirmation=request.full_access_confirmation),
            ),
            (
                "schedule/history", AutomationHistoryRequest, AutomationResponse,
                lambda _id, request: self._automation_history(request),
            ),
            (
                "schedule/runNow", AutomationRunNowRequest, AutomationResponse,
                lambda _id, request: self._automation_application().run_now(request.id, request.operation_id or _id),
            ),
            (
                "schedule/refresh", AutomationRefreshRequest, AutomationResponse,
                lambda _id, _request: self._refresh_automation_schedule(),
            ),
            (
                "run/listQueued",
                queued_run_dtos.QueuedRunListRequest,
                queued_run_dtos.QueuedRunListResponse,
                lambda _id, request: self._applications_or_error().queued_runs.list(request),
            ),
            (
                "run/updateQueued",
                queued_run_dtos.QueuedRunUpdateRequest,
                queued_run_dtos.QueuedRunChangeResponse,
                lambda _id, request: self._applications_or_error().queued_runs.update(request),
            ),
            (
                "run/steerQueued",
                queued_run_dtos.QueuedRunSteerRequest,
                queued_run_dtos.QueuedRunChangeResponse,
                lambda _id, request: self._applications_or_error().queued_runs.steer(request),
            ),
            (
                "run/deleteQueued",
                queued_run_dtos.QueuedRunDeleteRequest,
                queued_run_dtos.QueuedRunChangeResponse,
                lambda _id, request: self._applications_or_error().queued_runs.delete(request),
            ),
            (
                "sidebar/listPins",
                sidebar_dtos.SidebarListPinsRequest,
                sidebar_dtos.SidebarPinsResponse,
                lambda _id, request: self._applications_or_error().sidebar.list_pins(request),
            ),
            (
                "sidebar/setPinned",
                sidebar_dtos.SidebarSetPinnedRequest,
                sidebar_dtos.SidebarPinsResponse,
                lambda _id, request: self._applications_or_error().sidebar.set_pinned(request),
            ),
            (
                "project/createFolders",
                project_workspace_dtos.ProjectCreateFoldersRequest,
                schema_dtos.ProjectDto,
                lambda _id, request: self._applications_or_error().projects.create_folders(request),
            ),
            (
                "project/read",
                project_workspace_dtos.ProjectReadRequest,
                schema_dtos.ProjectDto,
                lambda _id, request: self._applications_or_error().projects.read(request),
            ),
            (
                "project/update",
                project_workspace_dtos.ProjectUpdateRequest,
                schema_dtos.ProjectDto,
                lambda _id, request: self._applications_or_error().projects.update(request),
            ),
            (
                "project/list",
                method_dtos.ProjectListRequestDto,
                method_dtos.ProjectListResponseDto,
                lambda _id, request: self._applications_or_error().projects.list(
                    request
                ),
            ),
            (
                "project/create",
                method_dtos.ProjectCreateRequestDto,
                method_dtos.ProjectCreateResponseDto,
                lambda _id, request: self._applications_or_error().projects.create(
                    request
                ),
            ),
            (
                "project/delete",
                method_dtos.ProjectDeleteRequestDto,
                method_dtos.ProjectDeleteResponseDto,
                lambda _id, request: self._applications_or_error().projects.delete(
                    request
                ),
            ),
            (
                "session/create",
                method_dtos.SessionCreateRequestDto,
                method_dtos.SessionCreateResponseDto,
                lambda _id, request: self._applications_or_error().sessions.create(
                    request
                ),
            ),
            (
                "session/fork", SessionForkRequest, SessionForkResponse,
                lambda _id, request: self._applications_or_error().session_forks.fork(request),
            ),
            (
                "session/createBranch",
                method_dtos.SessionCreateBranchRequestDto,
                method_dtos.SessionCreateBranchResponseDto,
                lambda _id, request: self._applications_or_error().sessions.create_branch(
                    request
                ),
            ),
            (
                "session/gitSwitchBranch",
                method_dtos.SessionGitSwitchBranchRequestDto,
                method_dtos.SessionGitSwitchBranchResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_switch_branch(
                    request
                ),
            ),
            (
                "session/gitCreateBranch",
                method_dtos.SessionGitCreateBranchRequestDto,
                method_dtos.SessionGitCreateBranchResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_create_branch(
                    request
                ),
            ),
            (
                "session/list",
                method_dtos.SessionListRequestDto,
                method_dtos.SessionListResponseDto,
                lambda _id, request: self._applications_or_error().sessions.list(
                    request
                ),
            ),
            (
                "toolCall/readText",
                method_dtos.ToolTextReadRequestDto,
                method_dtos.ToolTextReadResponseDto,
                lambda _id, request: self._applications_or_error().sessions.read_tool_text(request),
            ),
            (
                "toolCall/readContent",
                method_dtos.ToolContentReadRequestDto,
                method_dtos.ToolContentReadResponseDto,
                lambda _id, request: self._applications_or_error().sessions.read_tool_content(request),
            ),
            (
                "search/sessions", search_dtos.SearchRequest, search_dtos.SearchResponse,
                lambda _id, request: self._applications_or_error().search.search(request),
            ),
            (
                "session/readAround", search_dtos.ReadAroundRequest, method_dtos.SessionReadResponseDto,
                lambda _id, request: self._applications_or_error().search.read_around(request),
            ),
            (
                "session/read",
                method_dtos.SessionReadRequestDto,
                method_dtos.SessionReadResponseDto,
                lambda _id,
                request: self._applications_or_error().sessions.read_snapshot(request),
            ),
            (
                "workspace/findFiles",
                method_dtos.WorkspaceFindFilesRequestDto,
                method_dtos.WorkspaceFindFilesResponseDto,
                lambda _id, request: self._applications_or_error().workspace.find_files(
                    request
                ),
            ),
            (
                "workspace/listDirectory",
                method_dtos.WorkspaceListDirectoryRequestDto,
                method_dtos.WorkspaceListDirectoryResponseDto,
                lambda _id, request: self._applications_or_error().workspace.list_directory(
                    request
                ),
            ),
            (
                "workspace/readAsset",
                method_dtos.WorkspaceReadAssetRequestDto,
                method_dtos.WorkspaceReadAssetResponseDto,
                lambda _id, request: self._applications_or_error().workspace.read_asset(request),
            ),
            (
                "workspace/readFileForFind", search_dtos.FileFindRequest, search_dtos.FileFindResponse,
                lambda _id, request: self._applications_or_error().workspace.read_file_for_find(request),
            ),
            (
                "workspace/readFilePreview",
                method_dtos.WorkspaceReadFilePreviewRequestDto,
                method_dtos.WorkspaceReadFilePreviewResponseDto,
                lambda _id, request: self._applications_or_error().workspace.read_file_preview(
                    request
                ),
            ),
            (
                "review/listComments",
                review_dtos.ReviewCommentListRequestDto,
                review_dtos.ReviewCommentListResponseDto,
                lambda _id, request: self._applications_or_error().review.for_git_request(request).list_comments(
                    request
                ),
            ),
            (
                "review/createComment",
                review_dtos.ReviewCommentCreateRequestDto,
                review_dtos.ReviewCommentCreateResponseDto,
                lambda _id, request: self._applications_or_error().review.for_git_request(request).create_comment(
                    request
                ),
            ),
            (
                "review/deleteComment",
                review_dtos.ReviewCommentDeleteRequestDto,
                review_dtos.ReviewCommentDeleteResponseDto,
                lambda _id, request: self._applications_or_error().review.for_git_request(request).delete_comment(
                    request
                ),
            ),
            (
                "session/gitStage",
                method_dtos.SessionGitStageRequestDto,
                method_dtos.SessionGitStageResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_stage(
                    request
                ),
            ),
            (
                "session/gitUnstage",
                method_dtos.SessionGitUnstageRequestDto,
                method_dtos.SessionGitUnstageResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_unstage(
                    request
                ),
            ),
            (
                "session/gitDiscard",
                method_dtos.SessionGitDiscardRequestDto,
                method_dtos.SessionGitDiscardResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_discard(
                    request
                ),
            ),
            (
                "session/gitStageHunk",
                method_dtos.SessionGitStageHunkRequestDto,
                method_dtos.SessionGitStageHunkResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_stage_hunk(
                    request
                ),
            ),
            (
                "session/gitCommit",
                method_dtos.SessionGitCommitRequestDto,
                method_dtos.SessionGitCommitResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_commit(
                    request
                ),
            ),
            (
                "session/gitMerge",
                method_dtos.SessionGitMergeRequestDto,
                method_dtos.SessionGitMergeResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_merge(
                    request
                ),
            ),
            (
                "session/gitMergeAbort",
                method_dtos.SessionGitMergeAbortRequestDto,
                method_dtos.SessionGitMergeAbortResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_merge_abort(
                    request
                ),
            ),
            (
                "session/gitRebase",
                method_dtos.SessionGitRebaseRequestDto,
                method_dtos.SessionGitRebaseResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_rebase(
                    request
                ),
            ),
            (
                "session/gitRebaseContinue",
                method_dtos.SessionGitRebaseContinueRequestDto,
                method_dtos.SessionGitRebaseContinueResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_rebase_continue(
                    request
                ),
            ),
            (
                "session/gitRebaseAbort",
                method_dtos.SessionGitRebaseAbortRequestDto,
                method_dtos.SessionGitRebaseAbortResponseDto,
                lambda _id, request: self._applications_or_error().sessions.for_git_request(request).git_rebase_abort(
                    request
                ),
            ),
            (
                "session/gitRemoteStatus",
                method_dtos.SessionGitRemoteStatusRequestDto,
                method_dtos.SessionGitRemoteStatusResponseDto,
                lambda _id,
                request: self._applications_or_error().sessions.for_git_request(request).git_remote_status(
                    request
                ),
            ),
            (
                "session/rename",
                method_dtos.SessionRenameRequestDto,
                method_dtos.SessionRenameResponseDto,
                lambda _id, request: self._applications_or_error().sessions.rename(
                    request
                ),
            ),
            (
                "session/delete",
                method_dtos.SessionDeleteRequestDto,
                method_dtos.SessionDeleteResponseDto,
                lambda _id, request: self._applications_or_error().sessions.delete(
                    request
                ),
            ),
            (
                "session/handoff",
                method_dtos.SessionHandoffRequestDto,
                method_dtos.SessionHandoffResponseDto,
                lambda _id, request: self._applications_or_error().sessions.handoff(
                    request
                ),
            ),
            (
                "session/restoreWorktree",
                method_dtos.SessionRestoreWorktreeRequestDto,
                method_dtos.SessionRestoreWorktreeResponseDto,
                lambda _id, request: self._applications_or_error().sessions.restore_worktree(
                    request
                ),
            ),
            (
                "checkpoint/list",
                method_dtos.CheckpointListRequestDto,
                method_dtos.CheckpointListResponseDto,
                lambda _id, request: self._applications_or_error().checkpoints.list_checkpoints(
                    request.session_id
                ),
            ),
            (
                "checkpoint/rewind",
                method_dtos.CheckpointRewindRequestDto,
                method_dtos.CheckpointRewindResponseDto,
                lambda _id, request: self._applications_or_error().checkpoints.rewind_checkpoint(
                    request.session_id,
                    request.checkpoint_id,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "settings/read",
                method_dtos.SettingsReadRequestDto,
                method_dtos.SettingsReadResponseDto,
                lambda _id, _request: self._worktree_settings_response(),
            ),
            (
                "settings/update",
                method_dtos.SettingsUpdateRequestDto,
                method_dtos.SettingsUpdateResponseDto,
                lambda _id, request: self._worktree_settings_update(request),
            ),
            (
                "event/list",
                method_dtos.EventListRequestDto,
                method_dtos.EventListResponseDto,
                lambda _id, request: self._applications_or_error().sessions.list_events(
                    request
                ),
            ),
            *((method, request, response,
               lambda _id, payload, method=method: MemoryApplication(self.store, self.supervisor.events.deliver_pending).dispatch(method, payload))
              for method, request, response in MEMORY_METHODS),
            ("agent/catalog", AgentCatalogRequest, AgentCatalogResponse,
             lambda _id, _request: AgentCatalog(self.store.database.data_directory, self.model_config).list()),
            ("agent/definitionRead", AgentDefinitionReadRequest, AgentDefinitionDocument,
             lambda _id, request: self._agent_definitions().read(request)),
            ("agent/definitionSave", AgentDefinitionSaveRequest, AgentDefinitionDocument,
             lambda _id, request: self._agent_definitions().save(request)),
            ("agent/definitionRemove", AgentDefinitionRemoveRequest, AgentCatalogResponse,
             lambda _id, request: self._agent_definitions().remove(request)),
            ("agent/read", AgentReadRequest, CollaborationState,
             lambda _id, request: self.supervisor.collaboration.read_session(request.session_id)),
            ("backgroundTask/list", BackgroundTaskListRequest, BackgroundTaskList,
             lambda _id, request: self._background_tasks().list(request)),
            ("backgroundTask/stop", BackgroundTaskStopRequest, BackgroundTaskSummary,
             lambda _id, request: self._background_tasks().stop(request)),
            ("backgroundTask/promote", BackgroundTaskPromoteRequest, BackgroundTaskPromoteResult,
             lambda _id, request: self._background_tasks().promote(request)),
            ("agent/stop", AgentStopRequest, CollaborationState,
             lambda _id, request: self.supervisor.collaboration.stop_from_desktop(request.parent_run_id, request.agent_id)),
            ("agent/changes", AgentChangesRequest, AgentChanges,
             lambda _id, request: self.supervisor.collaboration.changes_from_desktop(ReviewAgentChanges(
                 agent_id=request.agent_id, path=request.path, offset_bytes=request.offset_bytes,
                 max_bytes=request.max_bytes), request.parent_run_id)),
            ("agent/discardWorkspace", AgentDiscardWorkspaceRequest, CollaborationState,
             lambda _id, request: self.supervisor.collaboration.discard_from_desktop(request.parent_run_id, request.agent_id)),
            *self._team_methods(),
            ("agent/message", AgentMessageFromUserRequest, CollaborationState,
             lambda _id, request: self.supervisor.collaboration.message_from_desktop(
                 request.parent_run_id, request.agent_id, request.operation_id, request.text)),
            ("planning/read", planning_dtos.PlanningReadRequest, planning_dtos.PlanningReadResponse,
             lambda _id, request: self._planning_application().read(request)),
            ("planning/answer", planning_dtos.AnswerInputRequest, planning_dtos.AnswerInputResponse,
             lambda _id, request: self._planning_application().answer(request)),
            ("plan/read", planning_dtos.PlanReadRequest, planning_dtos.PlanResponse,
             lambda _id, request: self._planning_application().read_plan(request)),
            ("plan/edit", planning_dtos.PlanEditRequest, planning_dtos.PlanResponse,
             lambda _id, request: self._planning_application().edit(request)),
            ("input/prepare", input_dtos.InputPrepareRequest, input_dtos.InputReferenceResponse,
             lambda _id, request: self._input_application().prepare(request)),
            ("input/read", input_dtos.InputReadRequest, input_dtos.InputPreviewResponse,
             lambda _id, request: self._input_application().read(request)),
            ("input/readAsset", input_dtos.InputReadAssetRequest, input_dtos.InputReadAssetResponse,
             lambda _id, request: self._input_application().read_asset(request)),
            ("input/draftRead", input_dtos.DraftReadRequest, input_dtos.DraftResponse,
             lambda _id, request: self._input_application().read_draft(request)),
            ("input/draftWrite", input_dtos.DraftWriteRequest, input_dtos.DraftResponse,
             lambda _id, request: self._input_application().write_draft(request)),
            (
                "run/start",
                method_dtos.RunStartRequestDto,
                method_dtos.RunStartResponseDto,
                lambda _id, request: self._applications_or_error().runs.start(request),
            ),
            (
                "run/cancel",
                method_dtos.RunCancelRequestDto,
                method_dtos.RunCancelResponseDto,
                lambda _id, request: self._applications_or_error().runs.cancel(request),
            ),
            (
                "context/usage",
                method_dtos.ContextUsageRequestDto,
                method_dtos.ContextUsageResponseDto,
                lambda _id, request: self._applications_or_error().runs.context_usage(
                    request
                ),
            ),
            ("context/details", method_dtos.ContextDetailsRequestDto, ContextDetails,
             lambda _id, request: self._applications_or_error().context.details(request.run_id)),
            ("context/compact", method_dtos.ContextCompactRequestDto, ContextCompactionRecord,
             lambda _id, request: self._applications_or_error().context.request_compaction(request.run_id)),
            (
                "run/resume",
                method_dtos.RunResumeRequestDto,
                method_dtos.RunResumeResponseDto,
                lambda _id, request: self._applications_or_error().runs.resume(request),
            ),
            (
                "model/presets",
                method_dtos.ModelPresetsRequestDto,
                method_dtos.ModelPresetsResponseDto,
                lambda _id, _request: self._applications_or_error().models.presets(),
            ),
            (
                "model/list",
                method_dtos.ModelListRequestDto,
                method_dtos.ModelListResponseDto,
                lambda _id,
                _request: self._applications_or_error().models.list_models(),
            ),
            (
                "model/create",
                method_dtos.ModelCreateRequestDto,
                method_dtos.ModelCreateResponseDto,
                lambda _id, request: self._applications_or_error().models.create(
                    provider=request.provider,
                    model_id=request.model_id,
                    api_key=request.api_key,
                    custom=request.custom,
                    qoder=request.qoder,
                    persist=request.persist,
                ),
            ),
            (
                "model/update",
                method_dtos.ModelUpdateRequestDto,
                method_dtos.ModelUpdateResponseDto,
                lambda _id, request: self._applications_or_error().models.update(
                    request.id,
                    provider=request.provider,
                    model_id=request.model_id,
                    api_key=request.api_key,
                    custom=request.custom,
                    qoder=request.qoder,
                ),
            ),
            (
                "model/delete",
                method_dtos.ModelDeleteRequestDto,
                method_dtos.ModelDeleteResponseDto,
                lambda _id, request: self._applications_or_error().models.delete(
                    request.id
                ),
            ),
            (
                "model/reorder",
                method_dtos.ModelReorderRequestDto,
                method_dtos.ModelReorderResponseDto,
                lambda _id, request: self._applications_or_error().models.reorder(
                    request.model_ids
                ),
            ),
            (
                "plugin/list",
                method_dtos.PluginListRequestDto,
                method_dtos.PluginListResponseDto,
                lambda _id,
                _request: self._applications_or_error().extensions.list_plugins(),
            ),
            (
                "plugin/setEnabled",
                method_dtos.PluginSetEnabledRequestDto,
                method_dtos.PluginSetEnabledResponseDto,
                lambda _id,
                request: self._set_plugin_enabled(request),
            ),
            (
                "plugin/remove",
                method_dtos.PluginRemoveRequestDto,
                method_dtos.PluginRemoveResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.remove_plugin(
                    plugin_id=request.plugin_id, operation_id=request.operation_id
                ),
            ),
            (
                "plugin/setHookTrust",
                method_dtos.PluginSetHookTrustRequestDto,
                method_dtos.PluginSetHookTrustResponseDto,
                lambda _id, request: self._applications_or_error().extensions.set_plugin_hook_trust(
                    plugin_id=request.plugin_id, content_hash=request.content_hash,
                    trusted=request.trusted, operation_id=request.operation_id,
                ),
            ),
            (
                "plugin/activate",
                method_dtos.PluginActivateRequestDto,
                method_dtos.PluginActivateResponseDto,
                lambda _id, request: self._applications_or_error().extensions.activate_plugin(
                    plugin_id=request.plugin_id, content_hash=request.content_hash,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "skill/list",
                method_dtos.SkillListRequestDto,
                method_dtos.SkillListResponseDto,
                lambda _id, request: self._applications_or_error().extensions.list_skills(
                    self._project_skill_workspace(request.session_id, request.project_id)
                ),
            ),
            (
                "resource/status", ResourceStatusRequest, ResourceStatus,
                lambda _id, _request: self.managed_resources.status(),
            ),
            (
                "resource/retry", ResourceRetryRequest, ResourceRetryResponse,
                lambda _id, request: self.managed_resources.retry(request),
            ),
            (
                "resource/cleanup", ResourceCleanupRequest, ResourceCleanupResponse,
                lambda _id, _request: self.managed_resources.cleanup(),
            ),
            (
                "skill/detail",
                method_dtos.SkillDetailRequestDto,
                method_dtos.SkillDetailResponseDto,
                lambda _id, request: self._applications_or_error().extensions.skill_detail(
                    qualified_id=request.qualified_id,
                    workspace=self._project_skill_workspace(request.session_id, request.project_id),
                ),
            ),
            (
                "skill/setEnabled",
                method_dtos.SkillSetEnabledRequestDto,
                method_dtos.ManagedSkillDto,
                lambda _id, request: self._applications_or_error().extensions.set_skill_enabled(
                    qualified_id=request.qualified_id, enabled=request.enabled
                ),
            ),
            (
                "skill/remove",
                method_dtos.SkillRemoveRequestDto,
                method_dtos.SkillRemoveResponseDto,
                lambda _id, request: self._applications_or_error().extensions.remove_skill(
                    qualified_id=request.qualified_id
                ),
            ),
            (
                "mcp/list",
                method_dtos.McpListRequestDto,
                method_dtos.McpListResponseDto,
                lambda _id,
                _request: self._applications_or_error().extensions.list_mcp_servers(),
            ),
            (
                "mcp/setEnabled",
                method_dtos.McpSetEnabledRequestDto,
                method_dtos.McpSetEnabledResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.set_mcp_enabled(
                    plugin_id=request.plugin_id,
                    server_id=request.server_id,
                    enabled=request.enabled,
                    consent=request.consent,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "mcp/create",
                method_dtos.McpCreateRequestDto,
                method_dtos.McpCreateResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.create_mcp_server(
                    server_id=request.server_id,
                    executable=request.executable,
                    argv=request.argv,
                    env=request.env,
                    env_names=request.env_names,
                    cwd=request.cwd,
                    permission_profile=request.permission_profile,
                    startup_timeout_seconds=request.startup_timeout_seconds,
                    tool_timeout_seconds=request.tool_timeout_seconds,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "mcp/update",
                method_dtos.McpUpdateRequestDto,
                method_dtos.McpUpdateResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.update_mcp_server(
                    server_id=request.server_id,
                    executable=request.executable,
                    argv=request.argv,
                    env=request.env,
                    env_names=request.env_names,
                    cwd=request.cwd,
                    permission_profile=request.permission_profile,
                    startup_timeout_seconds=request.startup_timeout_seconds,
                    tool_timeout_seconds=request.tool_timeout_seconds,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "mcp/remove",
                method_dtos.McpRemoveRequestDto,
                method_dtos.McpRemoveResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.remove_mcp_server(
                    server_id=request.server_id,
                    operation_id=request.operation_id,
                ),
            ),
            (
                "extension/read",
                method_dtos.ExtensionReadRequestDto,
                method_dtos.ExtensionReadResponseDto,
                lambda _id,
                _request: self._applications_or_error().extensions.read_extensions(),
            ),
            (
                "extension/readEvents",
                method_dtos.ExtensionReadEventsRequestDto,
                method_dtos.ExtensionReadEventsResponseDto,
                lambda _id,
                request: self._applications_or_error().extensions.read_extension_events(
                    after_event_id=request.after_event_id, limit=request.limit
                ),
            ),
        )
        draining_blocked = {
            "webSearch/save",
            "webAccess/save",
            "channel/save",
            "schedule/execute", "schedule/runNow",
            "run/updateQueued",
            "run/deleteQueued",
            "sidebar/setPinned",
            "run/start",
            "input/prepare",
            "input/draftWrite",
            "planning/answer",
            "agent/stop",
            "backgroundTask/stop",
            "backgroundTask/promote",
            "agent/message",
            "agent/discardWorkspace",
            "team/confirmRoster",
            "team/post",
            "team/taskUpdate",
            "team/setStatus",
            "team/stopMembers",
            "team/removeMember",
            "team/updateSettings",
            "agent/definitionSave",
            "agent/definitionRemove",
            "plan/edit",
            "model/create",
            "model/discoverCustom",
            "model/update",
            "model/delete",
            "model/reorder",
            "plugin/import",
            "plugin/setEnabled",
            "plugin/setHookTrust",
            "plugin/activate",
            "plugin/remove",
            "mcp/setEnabled",
            "mcp/tools",
            "mcp/create",
            "mcp/update",
            "mcp/remove",
        }
        draining_blocked.update(method for method, _request, _response in MEMORY_METHODS if method not in {"memory/list", "memory/read", "memory/export"})
        personal_writes = {"personal/send", "personal/resolve", "personal/setCompleted", "personal/reset"}
        draining_blocked.update(personal_writes)
        reconfiguration_blocked = personal_writes | {"webSearch/save", "webAccess/save", "channel/save", "run/start", "schedule/execute", "schedule/runNow"}
        for name, request_type, response_type, handler in handlers:
            registry.register(
                MethodRegistration(
                    name=name,
                    request_type=request_type,
                    response_type=response_type,
                    handler=_DeferredSessionForkAdapter(self) if name == "session/fork" else _ApplicationMethodAdapter(handler, response_type),
                    allowed_when_draining=name not in draining_blocked and name != "session/fork",
                    allowed_during_reconfiguration=name not in reconfiguration_blocked and name != "session/fork",
                    error_mapper=_application_error_mapping,
                )
            )
        registry.register(MethodRegistration(
            name="remoteConnections/test", request_type=RemoteConnectionTestRequest, response_type=RemoteConnectionTestResponse,
            handler=_RemoteConnectionTestAdapter(self), allowed_when_draining=False,
            allowed_during_reconfiguration=False, error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="hook/configuration", request_type=HookConfigurationRequest, response_type=HookSourceList,
            handler=_ApplicationMethodAdapter(lambda _id, request: self._applications_or_error().extensions.hook_configuration(request), HookSourceList),
            allowed_when_draining=False, allowed_during_reconfiguration=False, error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="hook/history", request_type=HookHistoryRequest, response_type=HookActivityPage,
            handler=_ApplicationMethodAdapter(lambda _id, request: self._applications_or_error().extensions.hook_history(request), HookActivityPage),
            allowed_when_draining=True, allowed_during_reconfiguration=True, error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="mcp/tools", request_type=McpToolsRequest, response_type=McpToolsResponse,
            handler=_McpToolsAdapter(self), allowed_when_draining=False,
            allowed_during_reconfiguration=False, error_mapper=_application_error_mapping,
        ))
        for name, request_type, response_type, handler in (
            ("browser/status", BrowserStatusRequest, BrowserStatus, _BrowserTaskAdapter(
                self, lambda application, request: application.status(request), inline_when_draining=True)),
            ("browser/setTarget", BrowserTargetRequest, BrowserTargetResponse, _ApplicationMethodAdapter(
                lambda _id, request: self._browser_application().set_target(request), BrowserTargetResponse)),
            ("browser/setExtensionToken", BrowserExtensionTokenRequest, BrowserExtensionTokenResponse,
             _ApplicationMethodAdapter(lambda _id, request: self._browser_application().set_extension_token(request),
                                       BrowserExtensionTokenResponse)),
            ("browser/clearExtensionToken", BrowserExtensionTokenClearRequest, BrowserExtensionTokenResponse,
             _ApplicationMethodAdapter(lambda _id, request: self._browser_application().clear_extension_token(request),
                                       BrowserExtensionTokenResponse)),
            ("browser/revokeGrant", BrowserGrantRevokeRequest, BrowserGrantRevokeResponse, _ApplicationMethodAdapter(
                lambda _id, request: self._browser_application().revoke(request), BrowserGrantRevokeResponse)),
            ("browser/close", BrowserCloseRequest, BrowserCloseResponse,
             _BrowserTaskAdapter(self, lambda application, _request: application.close())),
            ("browser/open", BrowserOpenRequest, BrowserOpenResponse,
             _BrowserTaskAdapter(self, lambda application, _request: application.open())),
            ("browser/clearProfile", BrowserClearRequest, BrowserClearResponse,
             _BrowserTaskAdapter(self, lambda application, _request: application.clear_profile())),
        ):
            registry.register(MethodRegistration(
                name=name, request_type=request_type, response_type=response_type, handler=handler,
                allowed_when_draining=name == "browser/status", allowed_during_reconfiguration=True,
                error_mapper=_application_error_mapping,
            ))
        registry.register(MethodRegistration(
            name="plugin/builtin", request_type=BuiltinPluginRequest, response_type=BuiltinPluginsResponse,
            handler=_ApplicationMethodAdapter(
                lambda _id, request: self._builtin_plugins(request),
                BuiltinPluginsResponse,
            ),
            allowed_when_draining=False, allowed_during_reconfiguration=False, error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="mcp/connection", request_type=McpConnectionRequest, response_type=McpConnectionState,
            handler=_ApplicationMethodAdapter(
                lambda _id, request: self._applications_or_error().extensions.mcp_connection(
                    request, self._required_async_kernel()
                ),
                McpConnectionState,
            ),
            allowed_when_draining=False, allowed_during_reconfiguration=False, error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="model/qoder", request_type=QoderConnectionRequest, response_type=QoderConnectionState,
            handler=_ApplicationMethodAdapter(lambda _id, request: self.qoder.connection(request), QoderConnectionState),
            allowed_when_draining=False, allowed_during_reconfiguration=False,
            error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="model/discoverCustom", request_type=CustomProviderRequest,
            response_type=CustomProviderResult, handler=_CustomProviderAdapter(self),
            allowed_when_draining=False, allowed_during_reconfiguration=False,
            error_mapper=_application_error_mapping,
        ))
        registry.register(MethodRegistration(
            name="session/gitSuggestCommitMessage",
            request_type=method_dtos.SessionGitSuggestCommitMessageRequestDto,
            response_type=method_dtos.SessionGitSuggestCommitMessageResponseDto,
            handler=_DeferredGitCommitMessageAdapter(self),
            allowed_when_draining=False, allowed_during_reconfiguration=False,
            error_mapper=_application_error_mapping,
        ))
        registry.register(
            MethodRegistration(
                name="session/gitFetch",
                request_type=method_dtos.SessionGitFetchRequestDto,
                response_type=method_dtos.SessionGitFetchResponseDto,
                handler=_DeferredGitFetchAdapter(self),
                allowed_when_draining=False,
                allowed_during_reconfiguration=False,
                error_mapper=_application_error_mapping,
            )
        )
        registry.register(
            MethodRegistration(
                name="session/gitPull",
                request_type=method_dtos.SessionGitPullRequestDto,
                response_type=method_dtos.SessionGitPullResponseDto,
                handler=_DeferredGitPullAdapter(self),
                allowed_when_draining=False,
                allowed_during_reconfiguration=False,
                error_mapper=_application_error_mapping,
            )
        )
        registry.register(
            MethodRegistration(
                name="session/gitPush",
                request_type=method_dtos.SessionGitPushRequestDto,
                response_type=method_dtos.SessionGitPushResponseDto,
                handler=_DeferredGitPushAdapter(self),
                allowed_when_draining=False,
                allowed_during_reconfiguration=False,
                error_mapper=_application_error_mapping,
            )
        )
        registry.register(
            MethodRegistration(
                name="plugin/import",
                request_type=method_dtos.PluginImportRequestDto,
                response_type=method_dtos.PluginImportResponseDto,
                handler=_DeferredPluginImportAdapter(self),
                allowed_when_draining=False,
                allowed_during_reconfiguration=True,
                error_mapper=_application_error_mapping,
            )
        )
        for name, request_type, response_type, method_name in (
            (
                "project/gitContext",
                method_dtos.GitContextRequestDto,
                method_dtos.GitContextResponseDto,
                "git_context",
            ),
            (
                "session/gitStatus",
                method_dtos.SessionGitStatusRequestDto,
                method_dtos.SessionGitStatusResponseDto,
                "git_status",
            ),
            (
                "session/gitDiff",
                method_dtos.SessionGitDiffRequestDto,
                method_dtos.SessionGitDiffResponseDto,
                "git_diff",
            ),
        ):
            registry.register(
                MethodRegistration(
                    name=name,
                    request_type=request_type,
                    response_type=response_type,
                    handler=_DeferredGitObserveAdapter(
                        self, kind=name, method_name=method_name
                    ),
                    allowed_when_draining=True,
                    allowed_during_reconfiguration=True,
                    error_mapper=_application_error_mapping,
                )
            )
        return registry

    def _worktree_settings_response(self) -> method_dtos.SettingsReadResponseDto:
        if self.worktree_retention is None:
            raise ApplicationError("INTERNAL_ERROR", "Worktree settings unavailable")
        settings = self.worktree_retention.settings.read()
        return method_dtos.SettingsReadResponseDto.model_validate(
            {
                "automaticCleanup": settings.automatic_cleanup,
                "managedWorktreeLimit": settings.managed_worktree_limit,
                "updatedAt": int(settings.updated_at.timestamp() * 1000),
            }
        )

    def _worktree_settings_update(
        self, request: method_dtos.SettingsUpdateRequestDto
    ) -> method_dtos.SettingsUpdateResponseDto:
        if self.worktree_retention is None:
            raise ApplicationError("INTERNAL_ERROR", "Worktree settings unavailable")
        try:
            settings = self.worktree_retention.settings.update(
                automatic_cleanup=request.automatic_cleanup,
                managed_worktree_limit=request.managed_worktree_limit,
            )
        except ValueError as error:
            raise ApplicationInvalidParamsError("INVALID_PARAMS", str(error)) from error
        return method_dtos.SettingsUpdateResponseDto.model_validate(
            {
                "automaticCleanup": settings.automatic_cleanup,
                "managedWorktreeLimit": settings.managed_worktree_limit,
                "updatedAt": int(settings.updated_at.timestamp() * 1000),
            }
        )

    def _planning_application(self) -> PlanningApplication:
        return PlanningApplication(self.store, self.supervisor.schedule_next,
                                   self.supervisor.events.deliver_pending, self._scan_text)

    def _remote_connections_application(self) -> RemoteConnectionsApplication:
        return RemoteConnectionsApplication(
            RemoteConnectionRepository(self.store.database), self._required_async_kernel(),
        )

    def _shell_environment_application(self) -> ShellEnvironmentApplication:
        return ShellEnvironmentApplication(ShellEnvironmentRepository(self.store.database))

    def _guardrails_application(self) -> GuardrailsApplication:
        return GuardrailsApplication(GuardrailSettingsRepository(self.store.database))

    def _guardrails_save(self, request: GuardrailsSaveRequest) -> GuardrailsResponse:
        response = self._guardrails_application().save(request)
        self.supervisor.events.deliver_pending()
        return response

    def _personalization_application(self) -> PersonalizationApplication:
        return PersonalizationApplication(PersonalizationRepository(self.store.database), self._scan_text)

    def _personalization_save(self, request: PersonalizationSaveRequest) -> PersonalizationResponse:
        result = self._personalization_application().save(request)
        self.supervisor.events.deliver_pending()
        return result

    def _shell_environment_save(self, request: ShellEnvironmentSaveRequest) -> ShellEnvironmentResponse:
        response = self._shell_environment_application().save(request)
        self.supervisor.events.deliver_pending()
        return response

    def _web_search_application(self) -> WebSearchApplication:
        directory = self.store.database.data_directory
        if directory is None:
            raise ApplicationError("INVALID_STATE", "数据目录尚未就绪。")
        return WebSearchApplication(WebSearchRepository(self.store.database), SecretFiles(directory / "web-search-secrets"))

    def _web_access_save(self, request: WebAccessSaveRequest) -> WebAccessSettings:
        response = self._web_search_application().save_access(request)
        self.supervisor.events.deliver_pending()
        return response

    def _web_search_save(self, request: WebSearchSaveRequest) -> WebSearchResponse:
        response = self._web_search_application().save(request)
        self.supervisor.events.deliver_pending()
        return response

    def _personal_request(self, _request_id, request):
        if self.personal is None:
            raise ApplicationError("INVALID_STATE")
        return self.personal.dispatch(request)

    def _channel_read(self, request: ChannelReadRequest) -> ChannelResponse:
        if self.channel_service is None:
            raise ApplicationError("INVALID_STATE", "channel service unavailable")
        return self.channel_service.read(request.channel)

    def _channel_save(self, request: ChannelSaveRequest) -> ChannelResponse:
        if self.channel_service is None:
            raise ApplicationError("INVALID_STATE", "channel service unavailable")
        try:
            self.channel_service.application.save(request)
        except (ChannelError, OSError) as error:
            raise ApplicationError("INVALID_PARAMS", "渠道保存失败，请检查配置、模型、项目及凭证文件权限。") from error
        response = self.channel_service.read(request.channel)
        self.supervisor.events.publish_transient(
            "channel/updated",
            {"channel": response.connection.channel if response.connection else request.channel},
        )
        return response

    def _automation_application(self) -> AutomationApplication:
        if self.store.automations is None:
            applications = self._applications_or_error()
            self.store.automations = AutomationApplication(self.store,
                resolve_model=applications.runs.select_automation_model,
                publish=self._publish_automation_change, launch=self._launch_automation,
                scan_text=self._scan_text)
        return self.store.automations

    def _background_tasks(self) -> BackgroundTaskApplication:
        return BackgroundTaskApplication(
            self.store, stop_command=self.supervisor.stop_background_command,
            publish=self.supervisor.events.publish,
            release_command=self.supervisor.release_foreground_command,
        )

    def _goal_request(self, request: GoalRequest) -> GoalView:
        # Each method's request type only accepts its own actions.
        return GoalApplication(self.store, resolve_model=self._applications_or_error().runs.select_automation_model,
            changed=self._goal_changed).execute(request)

    def _on_session_idle(self) -> None:
        self._wake_goals()
        try:
            self.supervisor.teams.finish_dissolving()
            self.supervisor.teams.finish_removals()
            self.supervisor.teams.wake_ready_soon()
        except Exception:
            logger.exception("Team wake admission failed")

    def _start_team_wake(self, wake) -> None:
        """Admit one pending team wake as an ordinary Run in a managed task."""
        if not self.initialized or self.supervisor.control_state is not RuntimeControlState.RUNNING:
            return
        with self.supervisor.lock:
            preparing = getattr(self, "_preparing_team_wakes", None)
            if preparing is None:
                preparing = self._preparing_team_wakes = set()
            if wake.wake_id in preparing:
                return
            preparing.add(wake.wake_id)

        def execute(cancel: threading.Event) -> None:
            from eidos_runtime.domain.teams import TeamRejected
            try:
                if cancel.is_set():
                    return
                outcome = self._applications_or_error().runs.start(method_dtos.RunStartRequestDto(
                    sessionId=wake.session_id, userInput="Team update", modelId=wake.model_id,
                    reasoningSelection=wake.reasoning_selection, approvalMode=wake.approval_mode,
                    fullAccessConfirmation=wake.full_access_confirmation,
                ), team_wake_id=wake.wake_id)
                outcome.release_after_commit()
            except TeamRejected:
                pass
            except Exception as error:
                # A wake that cannot start (for example a removed model) must not retry forever.
                logger.warning("Team wake could not start wake_id=%s code=%s", wake.wake_id, getattr(error, "code", type(error).__name__))
                self.supervisor.teams.repository.obsolete_wake(wake.wake_id)
            finally:
                with self.supervisor.lock:
                    self._preparing_team_wakes.discard(wake.wake_id)
                self.supervisor.events.deliver_pending()

        if not self.supervisor.start_managed_task("team-wake", execute):
            with self.supervisor.lock:
                self._preparing_team_wakes.discard(wake.wake_id)

    def _team_methods(self):
        teams = lambda: self.supervisor.teams  # noqa: E731 - resolved per call after Runtime binding
        handlers = {
            "team/read": lambda _id, request: teams().session_state(request.session_id),
            "team/messages": lambda _id, request: self._team_call(lambda: teams().repository.messages_page(
                request.team_id, USER_ACTOR, after=request.after, limit=request.limit, member=request.member,
                task=request.task, channel=request.channel)),
            "team/memberChanges": lambda _id, request: self._team_call(lambda: teams().member_changes(
                request.team_id, request.name, path=request.path, offset=request.offset_bytes, max_bytes=request.max_bytes)),
            "team/confirmRoster": lambda _id, request: self._team_call(lambda: teams().decide(
                request.proposal_id, request.operation_id, request.decision)),
            "team/post": lambda _id, request: self._team_call(lambda: teams().post(
                request.team_id, request.operation_id, request.message)),
            "team/taskUpdate": lambda _id, request: self._team_call(lambda: teams().task_update(request.team_id, request.request)),
            "team/setStatus": lambda _id, request: self._team_call(lambda: teams().set_status(request.team_id, request.status)),
            "team/stopMembers": lambda _id, request: self._team_call(lambda: teams().stop_members(request.team_id)),
            "team/removeMember": lambda _id, request: self._team_call(lambda: teams().remove_member(
                request.team_id, request.name, "removed by the user", USER_ACTOR, discard_changes=request.discard_changes)),
            "team/updateSettings": lambda _id, request: self._team_call(lambda: teams().update_settings(
                request.team_id, auto_wake_lead=request.auto_wake_lead, run_settings=request.run_settings)),
        }
        return [(method, request, response, handlers[method]) for method, request, response in team_dtos.TEAM_METHODS]

    def _team_call(self, call):
        from eidos_runtime.application.errors import ApplicationError
        from eidos_runtime.domain.teams import TeamRejected
        try:
            return call()
        except TeamRejected as error:
            raise ApplicationError(_TEAM_ERROR_CODES.get(str(error), "TEAM_INVALID_REQUEST"), str(error)) from error

    def _goal_changed(self) -> None:
        self.supervisor.events.deliver_pending()
        self._wake_goals()

    def _wake_goals(self) -> None:
        if not self.initialized or self.supervisor.control_state is not RuntimeControlState.RUNNING:
            return
        repository = GoalRepository(self.store.database)
        teams = getattr(self.supervisor, "teams", None)
        for intent_id, goal in repository.ready_continuations():
            if teams is not None and teams.repository.working(goal.session_id):
                # The intent stays pending; the next idle edge re-checks it.
                continue
            with self.supervisor.lock:
                preparing = getattr(self, "_preparing_goal_intents", None)
                if preparing is None:
                    self._preparing_goal_intents: set[str] = set()
                if intent_id in self._preparing_goal_intents:
                    continue
                self._preparing_goal_intents.add(intent_id)
            def execute(cancel: threading.Event, intent_id: str = intent_id, goal=goal) -> None:
                try:
                    if cancel.is_set():
                        return
                    outcome = self._applications_or_error().runs.start(method_dtos.RunStartRequestDto(
                        sessionId=goal.session_id, userInput=goal.objective, modelId=goal.model.model_id,
                        reasoningSelection=goal.model.reasoning_selection, approvalMode=goal.approval_mode,
                        fullAccessConfirmation=goal.full_access_confirmation,
                        references=list(goal.reference_ids),
                    ), goal_intent_id=intent_id)
                    outcome.release_after_commit()
                except GoalError as error:
                    if error.code not in {"goal_session_busy", "goal_revision_conflict"}:
                        repository.fail_preparation(goal.id, goal.sample(), error.code)
                except Exception as error:
                    logger.exception("Goal Run preparation failed goal_id=%s", goal.id)
                    repository.fail_preparation(goal.id, goal.sample(), getattr(error, "code", "MODEL_UNAVAILABLE"))
                finally:
                    with self.supervisor.lock:
                        self._preparing_goal_intents.discard(intent_id)
                    self.supervisor.events.deliver_pending()
                    self._wake_goals()
            if not self.supervisor.start_managed_task("goal-prepare", execute):
                with self.supervisor.lock:
                    self._preparing_goal_intents.discard(intent_id)

    def _publish_automation_change(self) -> None:
        # The plan is committed. Transport retries must not keep waking the timer.
        if self.automation_scheduler is not None:
            self.automation_scheduler.wake()
        self.supervisor.events.deliver_pending()

    def _automation_history(self, request: AutomationHistoryRequest) -> AutomationResponse:
        repository = self._automation_application().repository
        repository.read(request.id)
        try:
            after = int(request.cursor or "0")
            if after < 0:
                raise ValueError
        except ValueError:
            raise AutomationError("invalid_arguments", t("分页游标无效。")) from None
        items, cursor = repository.history(request.id, after)
        return AutomationResponse(kind="history", occurrences=items, next_cursor=cursor)

    def _deliver_reminder(self, application: AutomationApplication, occurrence_id: str) -> None:
        """A reminder needs no model: write it into the personal chat and ask Desktop to show it."""
        from datetime import datetime

        from eidos_runtime.persistence.personal import record_notice, task_language

        occurrence = application.repository.occurrence(occurrence_id)
        try:
            with self.store.database.read_transaction() as db:
                language = task_language(db, occurrence.snapshot)
            with speaking(language):
                text = t("提醒你：{prompt}", prompt=occurrence.snapshot.prompt)
                if not occurrence.scheduled_for.startswith("manual:"):  # 立即执行 has no planned time to be late for.
                    planned = datetime.fromisoformat(occurrence.scheduled_for)
                    if (application.clock() - planned).total_seconds() > 120:
                        local = planned.astimezone()
                        text += t("（原定 {hour}:{minute:02d}）", hour=local.hour, minute=local.minute)
            if application.repository.deliver(occurrence_id, lambda db, item: record_notice(db, item.id, text)):
                self.supervisor.events.publish_transient("personal/reminder", {"text": text})
        except Exception:
            # An occurrence left in preparation would block every later time of this reminder.
            logger.exception("Reminder could not be delivered: %s", occurrence.automation_id)
            application.repository.finish(occurrence_id, t("提醒没能送达。"))
        self.supervisor.events.deliver_pending()

    def _refresh_automation_schedule(self) -> AutomationResponse:
        if self.automation_scheduler is not None:
            self.automation_scheduler.refresh()
        return AutomationResponse(kind="list")

    def _launch_automation(self, occurrence_id: str) -> None:
        application = self._automation_application()
        if application.repository.occurrence(occurrence_id).snapshot.delivery == "message":
            self._deliver_reminder(application, occurrence_id)
            return
        def execute(cancel: threading.Event) -> None:
            occurrence = application.repository.occurrence(occurrence_id)
            task = occurrence.snapshot
            try:
                if cancel.is_set():
                    raise AutomationError("automation_canceled", t("执行准备已停止。"))
                applications = self._applications_or_error()
                application.resolve_model(task.model)
                session_id = task.target.session_id
                if session_id is None:
                    from uuid import uuid5, NAMESPACE_URL
                    root = application.repository.project_root(task.target.project_id) if task.target.project_id else None
                    session = applications.sessions.create(method_dtos.SessionCreateRequestDto(
                        operationId=str(uuid5(NAMESPACE_URL, "automation/session/" + occurrence.id)),
                        workspaceRoot=root if task.target.project_id is None else None,
                        projectId=task.target.project_id,
                        executionMode=task.target.execution.execution_mode,
                        baseRef=task.target.execution.base_ref,
                        workspaceNameHint=task.name if root is None else None,
                    ))
                    session_id = session.id
                    application.repository.prepared_session(occurrence.id, session_id)
                    self.store.rename_session(session_id, task.session_title())
                if cancel.is_set() or self.supervisor.control_state is not RuntimeControlState.RUNNING:
                    raise AutomationError("automation_canceled", t("执行准备已停止。"))
                outcome = applications.runs.start(method_dtos.RunStartRequestDto(
                    sessionId=session_id, userInput=task.prompt, modelId=task.model.model_id,
                    reasoningSelection=task.model.reasoning_selection, approvalMode=task.approval_mode,
                    fullAccessConfirmation=task.full_access_confirmation,
                ), automation_occurrence_id=occurrence.id)
                outcome.release_after_commit()
                self.supervisor.events.deliver_pending()
            except Exception as error:
                logger.exception("Scheduled task preparation failed: %s", task.id)
                code = error.code if isinstance(error, (ApplicationError, AutomationError)) else ""
                reasons = {
                    "MODEL_NOT_AVAILABLE": t("任务模型已不可用，请重新选择模型。"),
                    "INVALID_PARAMS": t("任务的思考配置已不适用于当前模型，请重新选择。"),
                    "RESOURCE_NOT_FOUND": t("目标会话或项目已不存在。"),
                    "WORKSPACE_IDENTITY_CHANGED": t("工作区身份已改变，请检查执行目录。"),
                    "WORKSPACE_BOUNDARY_VIOLATION": t("执行目录不符合工作区要求，请重新选择。"),
                    "GIT_WORKTREE_MISSING": t("本地工作树已清理，请先恢复工作树。"),
                    "WORKTREE_RESTORE_REQUIRED": t("本地工作树需要恢复，请先处理原会话。"),
                    "GIT_WORKTREE_INVALID": t("工作树或起始分支不可用，请检查执行配置。"),
                }
                reason = str(error) if isinstance(error, AutomationError) else reasons.get(code, t("任务准备失败，请检查执行位置后重试。"))
                application.repository.finish(occurrence_id, reason, pause=code in {
                    "MODEL_NOT_AVAILABLE", "INVALID_PARAMS", "RESOURCE_NOT_FOUND", "WORKSPACE_IDENTITY_CHANGED", "WORKSPACE_BOUNDARY_VIOLATION",
                    "GIT_WORKTREE_MISSING", "WORKTREE_RESTORE_REQUIRED", "GIT_WORKTREE_INVALID",
                    "automation_target_unavailable", "automation_verification_required",
                }, skipped=code in {"automation_revision_conflict", "automation_session_busy", "automation_canceled"})
                self.supervisor.events.deliver_pending()
        if not self.supervisor.start_managed_task("automation-prepare", execute):
            application.repository.finish(occurrence_id, t("应用正在关闭或重新配置。"))

    def _agent_definitions(self) -> AgentDefinitionsApplication:
        return AgentDefinitionsApplication(AgentCatalog(self.store.database.data_directory, self.model_config))

    def _input_application(self) -> InputContextApplication:
        return InputContextApplication(self.store, self._applications_or_error().extensions, self._scan_text, AgentCatalog(self.store.database.data_directory, self.model_config),
                                       skill_workspace=self._project_skill_workspace)

    def _project_skill_workspace(self, session_id: str | None, project_id: str | None) -> Path | None:
        if session_id is None and project_id is None:
            return None
        return self._applications_or_error().workspace.project_skill_workspace(session_id, project_id)

    def _applications_or_error(self) -> _RuntimeApplications:
        """Return initialized use cases, retaining no second state authority."""

        if self._applications is None:
            if self.store.health_state != "ready":
                raise ApplicationError("STORAGE_HEALTH_ONLY")
            self._applications = self._build_applications()
        return self._applications

    def _before_session_delete(self, session_id: str) -> None:
        self.supervisor.hooks.end_session(session_id)
        checkpoints = self._checkpoint_application
        if checkpoints is not None:
            try:
                checkpoints.release_for_session(session_id)
            except Exception:
                # The Session delete transaction detaches any snapshot left behind.
                logger.exception("Checkpoint cleanup before Session delete failed session_id=%s", session_id)
        workspaces = self.supervisor.collaboration.workspaces
        if workspaces is not None:
            try:
                workspaces.release_for_session(session_id)
            except Exception:
                # Startup Recovery removes child Worktrees whose Session is gone.
                logger.exception("Child Worktree cleanup before Session delete failed session_id=%s", session_id)

    def _build_applications(self) -> _RuntimeApplications:
        if self.worktree_manager is None:
            self.worktree_manager = WorktreeManager(self.store.database)
        task_lifecycle = TaskLifecycleApplication(
            _ServerTaskLifecycleRuntime(self.supervisor)
        )
        session_lifecycle = SessionLifecycleCoordinator()
        sessions = SessionApplication(
            self.store,
            scan_text=self._scan_text,
            worktree_manager=self.worktree_manager,
            lifecycle=session_lifecycle,
            retention=self.worktree_retention,
            repository_runtime=self.repository_runtime,
            before_delete=self._before_session_delete,
            commit_message_generator=self._generate_commit_message,
        )
        return _RuntimeApplications(
            search=SearchApplication(SearchRepository(self.store.database), SessionRepository(self.store.database)),
            queued_runs=QueuedRunApplication(
                QueuedRunRepository(self.store.database), self.supervisor.events,
                self._scan_text, self._discard_model_config,
            ),
            sidebar=SidebarApplication(SidebarRepository(self.store.database), self.supervisor.events),
            projects=ProjectApplication(
                self.worktree_manager.repository,
                lifecycle=session_lifecycle,
                create_project=self.worktree_manager.create_project,
                cleanup_empty_sessions=sessions.cleanup_empty_sessions_for_project,
            ),
            sessions=sessions,
            session_forks=SessionForkApplication(
                SessionHistoryRepository(self.store.database), sessions, session_lifecycle,
                self.supervisor.events, self.worktree_manager,
                self.worktree_retention.snapshot_service if self.worktree_retention else None,
            ),
            runs=RunApplication(
                agent_catalog=AgentCatalog(self.store.database.data_directory, self.model_config),
                store=self.store,
                runtime=self.supervisor,
                environment=_ServerRunEnvironment(self),
                lifecycle=task_lifecycle,
                scan_text=self._scan_text,
                worktree_manager=self.worktree_manager,
                session_repository=self.store.typed_runtime_repository(),
                lifecycle_coordinator=session_lifecycle,
                repository_runtime=self.repository_runtime,
            ),
            approvals=ApprovalApplication(
                self.store.typed_runtime_repository(),
                _ServerApprovalRuntime(self.supervisor),
            ),
            models=ModelApplication(self.model_config, qoder_name=self.qoder.model_name),
            extensions=ExtensionApplication(
                store=self.store,
                plugins=lambda: self.plugins,
                mcp_details=McpDetails(
                    lambda: self.plugins, self._required_async_kernel, self.supervisor.resources,
                    browser_launch=lambda: resolve_browser_launch(
                        self.store, self.browser_host, self.runtime_dependency_catalog,
                        discovery=True,
                    ),
                ),
            ),
            repository_factory=self.repository_factory,
            repository_runtime=self.repository_runtime,
            context=ContextApplication(
                snapshots=self.store.context_snapshot_repository(),
                management=ContextManagementRepository(self.store.database),
            ),
            task_lifecycle=task_lifecycle,
            workspace=WorkspaceExplorerApplication(
                self.store.typed_runtime_repository(),
                worktree_manager=self.worktree_manager,
                scan_text=self._scan_text,
                on_changes=lambda session_id, changes, root: self.send({
                    "jsonrpc": "2.0",
                    "method": "workspace/changed",
                    "params": {
                        "sessionId": session_id,
                        "paths": [change.path for change in changes],
                        "workspaceRoot": str(root),
                    },
                }),
            ),
            review=ReviewApplication(
                ReviewCommentRepository(self.store.database),
                git=sessions,
                scan_text=self._scan_text,
            ),
            checkpoints=self._build_checkpoints_application(),
        )

    def _build_checkpoints_application(self) -> CheckpointApplication:
        app = CheckpointApplication(
            self.store.database,
            self.worktree_manager,
            self.worktree_retention.snapshot_service if self.worktree_retention else None,
        )
        self.supervisor.checkpoint_capture = app.capture_run_checkpoint
        self._checkpoint_application = app
        return app

    def _set_interface_language(self, language: Language) -> method_dtos.InterfaceLanguageResponse:
        set_interface_language(language)
        return method_dtos.InterfaceLanguageResponse(language=language)

    def initialize(self, request_id: str, params: object) -> None:
        if not valid_initialize_params(params):
            self.send(protocol_error(request_id, -32602, "Invalid params"))
            return
        if self.initialized:
            self.send(business_error(request_id, "INVALID_STATE"))
            return
        if params["protocolVersion"] != PROTOCOL_VERSION:
            self.send(business_error(request_id, "PROTOCOL_VERSION_UNSUPPORTED"))
            return

        # Set before storage opens: recovery writes messages of its own.
        set_interface_language(params.get("language", "zh-CN"))
        startup_started = time.perf_counter()
        model_configured = False
        mxc_executor: ThreadPoolExecutor | None = None
        mxc_future: Future[MxcSelfTestResult] | None = None
        try:
            with startup_phase("storage"):
                self.store.initialize()
            if self.store.health_state == "ready":
                with startup_phase("runtime_dependencies"):
                    self.runtime_dependency_catalog = discover_runtime_dependency_catalog(store=self.store)
                    from eidos_runtime.infrastructure.managed_resource_catalog import ManagedResourceCatalog
                    if isinstance(self.runtime_dependency_catalog, ManagedResourceCatalog):
                        self.managed_resources.manager = self.runtime_dependency_catalog.resources
                    self.supervisor.bind_runtime_dependency_catalog(self.runtime_dependency_catalog)
                if sys.platform == "win32":
                    def _run_windows_self_test() -> MxcSelfTestResult:
                        with startup_phase("mxc_self_test"):
                            return run_mxc_self_test(self.runtime_dependency_catalog)

                    mxc_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="eidos-mxc-self-test")
                    mxc_future = mxc_executor.submit(_run_windows_self_test)
                self._attach_storage_logging()
                self.worktree_manager = WorktreeManager(self.store.database)
                with startup_phase("worktree_recovery"):
                    self.worktree_manager.recover()
                self.worktree_retention = WorktreeRetentionService(
                    self.store.database, self.worktree_manager
                )
                from eidos_runtime.application.agent_workspaces import AgentWorkspaceService
                agent_workspaces = AgentWorkspaceService(
                    self.store.database, self.worktree_manager, self.worktree_retention.snapshot_service,
                )
                self.supervisor.collaboration.bind_workspaces(agent_workspaces)
                try:
                    with startup_phase("agent_workspaces"):
                        agent_workspaces.reconcile()
                except Exception:
                    logger.exception("Agent Worktree recovery is incomplete")
                try:
                    with startup_phase("worktree_retention"):
                        self.worktree_retention.reconcile()
                except Exception:
                    logger.exception("Worktree retention recovery is incomplete")
                with startup_phase("sensitive_scanner"):
                    self.sensitive = SensitiveScanner()
                assert self.store.data_directory is not None
                with startup_phase("skills"):
                    deploy_system_skills(self.store.data_directory)
                    self.plugins = PluginCatalog(self.store)
                    self.plugins.connections.recover()
                    try:
                        BrowserGrantRepository(self.store.database).revoke_uninstalled_plugin_grants()
                    except Exception:
                        logger.exception("Browser grant repair is incomplete")
                    skill_management = SkillManagement(SkillCatalog(self.plugins))
                    skill_management.migrate_builtin_documents()
                    skill_management.cleanup()
                with startup_phase("model_config"):
                    self.model_config.initialize()
                    model_configured = self.model is not None or bool(self.model_config.list())
                self.async_kernel = RuntimeAsyncKernel(
                    resource_registry=self.supervisor.resources,
                )
                with startup_phase("async_kernel"):
                    self.async_kernel.start()
                self.model_gateway = ModelGateway(
                    self.model_config,
                    async_kernel=self.async_kernel,
                    resource_registry=self.supervisor.resources,
                    managed_resources=self.managed_resources.manager,
                )
                self.supervisor.bind_async_kernel(self.async_kernel)
                self.supervisor.on_session_idle = self._on_session_idle
                self.supervisor.teams.start_wake = self._start_team_wake
                with startup_phase("restart_verification"):
                    self.supervisor.verify_restart_state()
                with startup_phase("applications_and_handoffs"):
                    self._applications = self._build_applications()
                    self._applications.sessions.recover_handoffs()
                applications = self._applications_or_error()
                self.channel_service = ChannelService(ChannelApplication(ChannelRepository(self.store.database),
                    ChannelSecrets(self.store.data_directory), applications.sessions, applications.runs, self.model_config),
                    lambda: self.initialized and self.supervisor.control_state is RuntimeControlState.RUNNING,
                    self.supervisor.events.deliver_pending,
                    lambda target: self.supervisor.start_managed_task("channel-prepare", target),
                    on_change=lambda ch: self.supervisor.events.publish_transient("channel/updated", {"channel": ch}))
                self.supervisor.start_channel_service(self.channel_service.run)
                application = self._automation_application()
                self.automation_scheduler = AutomationScheduler(application.repository, self._launch_automation,
                    lambda: self.initialized and self.supervisor.control_state is RuntimeControlState.RUNNING,
                    self.supervisor.events.deliver_pending)
                self.supervisor.start_automation_service(self.automation_scheduler.run)
                self.store.database.memory.on_cleanup = self.store.collect_unreferenced_blobs
                self.storage_maintenance = StorageMaintenance(
                    self.store.database.memory,
                    lambda: (
                        not self.initialized
                        or self.supervisor.has_active_workers()
                        or self.supervisor.control_state is not RuntimeControlState.RUNNING
                    ),
                    self._idle_maintenance,
                )
                self.supervisor.start_managed_task("storage-maintenance", self.storage_maintenance.run, persistent=True)
                data_directory = self.store.data_directory
                if data_directory is not None:
                    # One Chrome per profile is shared by every Session; the
                    # persistent task closes it when idle and at shutdown.
                    self.browser_host = BrowserHost(data_directory / "browser" / "profiles" / "default")
                    self.supervisor.bind_browser_host(self.browser_host)
                    self.supervisor.start_managed_task("browser-host", self.browser_host.run, persistent=True)
        except (
            StorageError,
            ModelConfigError,
            SensitiveScanError,
            RuntimeDependencyCatalogError,
            SkillReadError,
            OSError,
            RuntimeError,
        ):
            if mxc_executor is not None:
                mxc_executor.shutdown(wait=True)
                mxc_executor = None
                mxc_future = None
            self._close_async_kernel()
            self._detach_storage_logging()
            logger.exception("Runtime storage initialization failed")
            self.send(business_error(request_id, "INTERNAL_ERROR"))
            return
        except BaseException:
            if mxc_executor is not None:
                mxc_executor.shutdown(wait=True)
            raise

        if self.store.health_state == "ready":
            if sys.platform == "win32":
                backend = "MXC"
                try:
                    assert mxc_future is not None
                    sandbox_test = mxc_future.result()
                finally:
                    if mxc_executor is not None:
                        mxc_executor.shutdown(wait=True)
                        mxc_executor = None
            else:
                backend = "Seatbelt"
                with startup_phase("seatbelt_self_test"):
                    sandbox_test = run_seatbelt_self_test()
            self.shell_available = sandbox_test.available
            if sandbox_test.available:
                logger.info("%s self-test passed", backend)
            else:
                logger.warning(
                    "%s self-test failed; Shell remains unavailable: %s",
                    backend, ",".join(sandbox_test.failures),
                )

        self.initialized = True
        self._start_request_dispatcher()
        if self.automation_scheduler is not None:
            self.automation_scheduler.wake()
        self.send(
            response(
                request_id,
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "runtimeVersion": __version__,
                    "capabilities": {
                        "runShell": self.shell_available,
                        "modelConfigured": model_configured,
                    },
                },
            )
        )
        if self.store.health_state == "ready":
            applications = self._applications_or_error()
            self.personal = PersonalApplication(self.store, applications.sessions, applications.runs,
                                                self._input_application(), self.supervisor, self._model_lease_for, self._scan_text,
                                                self._automation_application)
            self.personal.recover()
            with startup_phase("pending_events"):
                self.supervisor.events.deliver_pending()
        logger.info("Runtime initialized duration_ms=%.3f", (time.perf_counter() - startup_started) * 1000)
        self.managed_resources.warmup()
        self._warm_browser_resources()
        self.supervisor.schedule_next()
        if self.store.health_state == "ready":
            # Team wakes left pending by a restart start now, not at the next idle edge.
            try:
                self.supervisor.teams.wake_ready_soon()
            except Exception:
                logger.exception("Team wake admission failed")

    def _browser_application(self) -> BrowserApplication:
        self._applications_or_error()
        return BrowserApplication(
            self.store, self.supervisor.events, lambda: self.browser_host,
            lambda: self.managed_resources.manager,
        )

    def _builtin_plugins(self, request: BuiltinPluginRequest) -> BuiltinPluginsResponse:
        result = self._applications_or_error().extensions.builtin_plugins(request)
        if request.action == "install":
            self._warm_browser_resources()
        return result

    def _set_plugin_enabled(self, request: method_dtos.PluginSetEnabledRequestDto) -> object:
        result = self._applications_or_error().extensions.set_plugin_enabled(
            plugin_id=request.plugin_id, enabled=request.enabled, operation_id=request.operation_id,
        )
        if request.enabled:
            self._warm_browser_resources()
        return result

    def _warm_browser_resources(self) -> None:
        """Prepare the browser pack in the background once the plugin is enabled."""
        from eidos_runtime.extensions.browser_plugin import BROWSER_PLUGIN_ID
        from eidos_runtime.infrastructure.browser_runtime import BROWSER_PACK_ID

        manager = self.managed_resources.manager
        if self.plugins is None or manager is None:
            return
        record = self.plugins.store.plugin_record(BROWSER_PLUGIN_ID)
        if record is None or record.get("status") != "installed" or not record.get("enabled"):
            return
        if any(pack.id == BROWSER_PACK_ID for pack in manager.index.packs):
            self.managed_resources.retry(ResourceRetryRequest(pack_id=BROWSER_PACK_ID))

    def _idle_maintenance(self, cancel: threading.Event) -> None:
        if self.store.maintain_repository_cache(cancel):
            self.repository_runtime.discard_cached_generations()
        if not cancel.is_set():
            self.store.collect_unreferenced_blobs(cancel)

    def shutdown(self, request_id: str, params: object) -> None:
        if not isinstance(params, dict) or params:
            self.send(protocol_error(request_id, -32602, "Invalid params"))
            return
        if not self.initialized:
            self.repository_runtime.shutdown_all()
            self.send(response(request_id, {}))
            self.supervisor.lifecycle = RuntimeLifecycle.CLOSED
            self.shutting_down = True
            return
        try:
            if not self._drain_request_dispatcher():
                raise RuntimeShutdownTimeout("requests did not finish before shutdown")
            if self.plugins is not None:
                self.plugins.connections.close()
            self.supervisor.shutdown()
            self.repository_runtime.shutdown_all()
            self._close_workspace_explorer()
            self._cleanup_extensions()
            self._close_async_kernel()
            if self.store.health_state == "ready":
                self.store.cancel_active_async_operations()
                self.supervisor.events.deliver_pending()
                if self.store.pending_outbox_count():
                    raise ResourceRegistryError("event delivery is not quiescent")
            self.supervisor.resources.ensure_empty()
        except (
            RuntimeShutdownTimeout,
            RepositoryWatcherShutdownError,
            AsyncKernelCloseError,
            ResourceRegistryError,
        ):
            self.send(business_error(request_id, "RUNTIME_SHUTDOWN_TIMEOUT"))
            return
        self._clear_frozen_model_configs()
        self._detach_storage_logging()
        self.store.close()
        self.send(response(request_id, {}))
        self.supervisor.lifecycle = RuntimeLifecycle.CLOSED
        self.shutting_down = True
        logger.info("Runtime shutdown requested")

    def send(self, message: dict[str, object]) -> None:
        with self.output_lock:
            hit_fault("jsonrpc_output_disconnect")
            if self.output.closed:
                raise RuntimeOutputClosedError("runtime output channel is closed")
            try:
                write_message(self.output, message)
            except ValueError:
                if self.output.closed:
                    raise RuntimeOutputClosedError(
                        "runtime output channel is closed"
                    ) from None
                raise

    def _scan_text(self, value: str) -> str:
        if self.sensitive is None:
            raise SensitiveScanError("sensitive scanner unavailable")
        return self.sensitive.scan_text(value).text

    @staticmethod
    def _is_server_response(message: dict[str, object]) -> bool:
        return (
            message.get("jsonrpc") == "2.0"
            and isinstance(message.get("id"), str)
            and str(message["id"]).startswith("server-")
            and "method" not in message
            and set(message) <= {"jsonrpc", "id", "result", "error"}
            and (("result" in message) != ("error" in message))
        )

    def close(self) -> None:
        if self.supervisor.lifecycle is RuntimeLifecycle.CLOSED:
            return
        if not self._drain_request_dispatcher():
            logger.warning("Requests were still running when the Runtime closed")
        if not self.initialized or self.store.health_state != "ready":
            self.repository_runtime.shutdown_all()
            self._close_async_kernel()
            self._clear_frozen_model_configs()
            self._detach_storage_logging()
            self.store.close()
            self.supervisor.lifecycle = RuntimeLifecycle.CLOSED
            return
        try:
            if self.plugins is not None:
                self.plugins.connections.close()
            self.supervisor.shutdown()
            self.repository_runtime.shutdown_all()
            self._close_workspace_explorer()
            self._cleanup_extensions()
            self._close_async_kernel()
            self.store.cancel_active_async_operations()
            self.supervisor.events.deliver_pending()
            if self.store.pending_outbox_count():
                raise ResourceRegistryError("event delivery is not quiescent")
            self.supervisor.resources.ensure_empty()
        except (
            RuntimeShutdownTimeout,
            RepositoryWatcherShutdownError,
            AsyncKernelCloseError,
            ResourceRegistryError,
        ):
            raise
        self._clear_frozen_model_configs()
        self._detach_storage_logging()
        self.store.close()
        self.supervisor.lifecycle = RuntimeLifecycle.CLOSED

    def _attach_storage_logging(self) -> None:
        if self._storage_log_handler is not None:
            return
        handler = self.store.create_log_handler()
        logging.getLogger().addHandler(handler)
        self._storage_log_handler = handler

    def _detach_storage_logging(self) -> None:
        handler = self._storage_log_handler
        if handler is None:
            return
        self._storage_log_handler = None
        logging.getLogger().removeHandler(handler)
        handler.close()

    def _close_workspace_explorer(self) -> None:
        if self._applications is not None:
            self._applications.workspace.close()

    def _model_lease_for(
        self, model_id: str, *, lightest_reasoning: bool = False
    ) -> ModelClientLease:
        """Lease ``model_id``; ``lightest_reasoning`` asks for its lowest reasoning level."""
        if self.model is not None:
            return ModelClientLease(
                self.model,
                resource_registry=self.supervisor.resources,
                owner_id=model_id,
            )
        config = self.model_config.get(model_id)
        if config is None or self.model_gateway is None:
            raise ModelConfigError("model is not configured")
        if not lightest_reasoning:
            return self.model_gateway.acquire_lease(config)
        return self.model_gateway.acquire_lease(
            config,
            reasoning_selection=MODEL_CATALOG.lightest_reasoning_selection(
                model_id, config=config
            ),
        )

    def _model_lease_for_run(self, run_id: str) -> ModelClientLease:
        run = self.store.read_run(run_id)
        profile = self.store.read_model_profile(run_id)
        if self.model is not None:
            return self._model_lease_for(str(run["modelId"]))
        with self._frozen_model_configs_lock:
            config = self._frozen_model_configs.pop(run_id, None)
        if config is None:
            config = self.model_config.get(str(run["modelId"]))
            if config is None:
                raise ModelConfigError("model is not configured")
        if self.model_gateway is None:
            raise ModelConfigError("model gateway is unavailable")
        return self.model_gateway.acquire_lease(
            config, reasoning_selection=profile.reasoning_selection, frozen_profile=profile
        )

    def _freeze_model_config(self, run_id: str, config: ModelConfig) -> None:
        with self._frozen_model_configs_lock:
            self._frozen_model_configs[run_id] = config

    def _discard_model_config(self, run_id: str) -> None:
        with self._frozen_model_configs_lock:
            self._frozen_model_configs.pop(run_id, None)

    def _clear_frozen_model_configs(self) -> None:
        with self._frozen_model_configs_lock:
            self._frozen_model_configs.clear()

    def _schedule_title_generation(
        self, session_id: str, user_input: str, model_id: str, run_id: str
    ) -> None:
        operation, created = self.store.accept_async_operation(
            request_id=None,
            operation_id=f"title:{session_id}",
            scope="session/title",
            request={
                "sessionId": session_id,
                "userInput": user_input,
                "modelId": model_id,
                "runId": run_id,
            },
        )
        if not created:
            return
        scheduled = self.supervisor.start_managed_task(
            "title",
            lambda cancel: self._generate_title(
                session_id,
                user_input,
                model_id,
                run_id,
                operation.id,
                cancel,
            ),
            operation_id=operation.id,
        )
        if not scheduled:
            self.store.cancel_async_operation(operation.id)

    def _generate_title(
        self,
        session_id: str,
        user_input: str,
        model_id: str,
        run_id: str,
        async_operation_id: str,
        cancel: threading.Event,
    ) -> None:
        if cancel.is_set():
            self.store.cancel_async_operation(async_operation_id)
            return
        self.store.start_async_operation(async_operation_id)
        started = self.store.begin_title_generation_committed(session_id)
        self.supervisor.events.publish(started)
        lease: ModelClientLease | None = None
        failure_reason: str | None = None
        title = ""
        deadline_cancel = _TitleCancellation(
            cancel, time.monotonic() + TITLE_TIMEOUT_SECONDS
        )
        try:
            personalization = self.store.read_run_resolution_snapshot(run_id).personalization
            language = (
                personalization.preferences.preferred_language()
                if personalization is not None
                else None
            )
            lease = self._model_lease_for(model_id, lightest_reasoning=True)
            title = clean_session_title(
                lease.client.generate_title(
                    user_input, deadline_cancel, language=language
                )
            )
            if deadline_cancel.timed_out:
                failure_reason = "title_generation_timeout"
                title = ""
            elif title:
                title = clean_session_title(self._scan_text(title))
        except Exception as error:
            if cancel.is_set():
                self.store.cancel_async_operation(async_operation_id)
                return
            failure_reason = (
                "title_generation_timeout"
                if deadline_cancel.timed_out
                else "title_generation_failed"
            )
            logger.warning("Session title generation failed: %s", type(error).__name__)
        finally:
            if lease is not None:
                lease.close()
        if cancel.is_set():
            self.store.cancel_async_operation(async_operation_id)
            return
        title = title or clean_session_title(user_input) or t("新任务")
        completed = self.store.finish_title_generation_committed(
            session_id, title, failure_reason=failure_reason
        )
        self.supervisor.events.publish(completed)
        self.store.complete_async_operation(
            async_operation_id,
            {
                "sessionId": session_id,
                "title": title,
                "failureReason": failure_reason,
            },
        )

    def _generate_commit_message(
        self, model_id: str, draft: CommitMessageDraft, cancel: threading.Event
    ) -> str:
        """Ask ``model_id`` for a commit message within a bounded deadline."""

        if self.sensitive is None:
            raise SensitiveScanError("sensitive scanner unavailable")
        # Credentials in the diff never leave the machine; redaction does not
        # block the request because the user asked for this summary.
        prompt = COMMIT_MESSAGE_PROMPT.format(
            files=self.sensitive.redact_for_presentation(describe_draft_files(draft)).text,
            truncated="true" if draft.truncated else "false",
            diff=self.sensitive.redact_for_presentation(draft.patch).text,
        )
        deadline_cancel = _TitleCancellation(
            cancel, time.monotonic() + COMMIT_MESSAGE_TIMEOUT_SECONDS
        )
        lease = self._model_lease_for(model_id)
        try:
            client = lease.client
            limit = min(
                COMMIT_MESSAGE_MAX_OUTPUT_TOKENS, client.profile_snapshot.max_output_tokens
            )
            text = client.complete(
                ({"type": "user", "content": prompt},),
                deadline_cancel,
                lambda _delta: None,
                instructions=COMMIT_MESSAGE_SYSTEM_INSTRUCTIONS,
                allow_tools=False,
                max_output_tokens=limit,
            ).text
        finally:
            lease.close()
        if deadline_cancel.timed_out:
            raise TimeoutError("commit message generation timed out")
        return self._scan_text(text)

    def _required_async_kernel(self) -> RuntimeAsyncKernel:
        if self.async_kernel is None:
            raise ModelConfigError("runtime async kernel is not initialized")
        return self.async_kernel

    def _close_async_kernel(self) -> None:
        kernel = self.async_kernel
        if kernel is None:
            return
        kernel.close()
        if self.async_kernel is kernel:
            self.async_kernel = None

    def _cleanup_extensions(self) -> None:
        if self.plugins is not None:
            self.plugins.cleanup_removed()
            SkillManagement(SkillCatalog(self.plugins)).cleanup()


class _TitleCancellation(threading.Event):
    def __init__(self, cancel: threading.Event, deadline: float) -> None:
        super().__init__()
        self.cancel = cancel
        self.deadline = deadline

    def is_set(self) -> bool:
        return self.cancel.is_set() or self.timed_out

    def wait(self, timeout: float | None = None) -> bool:
        if self.is_set():
            return True
        remaining = max(0.0, self.deadline - time.monotonic())
        return (
            self.cancel.wait(remaining if timeout is None else min(timeout, remaining))
            or self.is_set()
        )

    @property
    def timed_out(self) -> bool:
        return time.monotonic() >= self.deadline


def _model_from_environment() -> ModelClient | None:
    fixture = os.environ.get("EIDOS_FAKE_MODEL")
    if fixture == "goal":
        return ScriptedModel([
            ModelResponse(text="目标仍在推进，下一轮继续核对完成条件。"),
            ModelResponse(tool_calls=(ModelToolCall("fake-goal-complete", "update_goal", {
                "status": "complete", "summary": "目标测试已完成。",
                "evidence": [{"requirement": "返回完成状态", "proof": "隔离测试模型已返回结构化声明。"}],
            }),)),
            ModelResponse(text="目标测试已完成。"),
        ])
    if fixture == "background":
        # Start a background command, end the turn, then answer once its result is delivered.
        # It runs until the test creates release-build, so a slow host cannot deliver it early.
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-background-shell", "run_shell", {
                "command": "for i in $(seq 600); do [ -e release-build ] && break; sleep 0.1; done; echo built",
                "runInBackground": True,
                "display_intent": "构建测试产物",
            }),)),
            ModelResponse(text="构建在后台运行，结束后继续。"),
            ModelResponse(text="后台构建已完成。"),
        ])
    if fixture == "todos":
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-todos-1", "update_todos", {"items": [
                {"content": "梳理现有筛选逻辑", "status": "completed"},
                {"content": "补充行为测试", "status": "in_progress"},
                {"content": "运行定向测试", "status": "pending"},
            ]}),)),
            ModelResponse(text="步骤测试已完成。"),
        ])
    if fixture == "team":
        # The lead proposes; every later call (lead, member, wakes) answers with text, so their order does not matter.
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-team-propose", "team_propose", {
                "objective": "整理说明", "members": [{"name": "alice", "role": "worker", "brief": "整理说明文档"}],
                "tasks": [{"key": "notes", "title": "整理说明", "owner": "alice"}],
            }),)),
            *(ModelResponse(text="团队测试已完成。") for _ in range(12)),
        ])
    if fixture == "cli-long-shell":
        # Record the shell's pid, then block, so a test can cancel mid-command.
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-cli-long-shell", "run_shell", {
                "command": "echo $$ > cli-shell.pid; exec sleep 60", "yieldTimeMs": 120000,
            }),)),
            ModelResponse(text="长命令已结束。"),
        ])
    if fixture == "cli-turns":
        # The second model call blocks in a command, so --max-turns 1 cancels it mid-Run.
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-cli-turns-read", "read_file", {"path": "README.md"}),)),
            ModelResponse(tool_calls=(ModelToolCall("fake-cli-turns-shell", "run_shell", {
                "command": "exec sleep 60", "yieldTimeMs": 120000,
            }),)),
            ModelResponse(text="第三次模型调用。"),
        ])
    if fixture == "cli-input":
        return ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("fake-cli-input", "request_user_input", {"questions": [{
                "id": "scope", "question": "改动范围？", "type": "single_select",
                "options": [{"id": "small", "label": "只改一处"}, {"id": "wide", "label": "全部替换"}],
                "recommendedOptionId": "small",
            }]}),)),
            ModelResponse(text="已按回答继续。"),
        ])
    if fixture == "cli-input-batch":
        # A later call in the same step keeps the Run running while the question waits.
        return ScriptedModel([
            ModelResponse(tool_calls=(
                ModelToolCall("fake-cli-input-batch", "request_user_input", {"questions": [{
                    "id": "scope", "question": "改动范围？", "type": "single_select",
                    "options": [{"id": "small", "label": "只改一处"}, {"id": "wide", "label": "全部替换"}],
                    "recommendedOptionId": "small",
                }]}),
                ModelToolCall("fake-cli-input-batch-read", "read_file", {"path": "README.md"}),
            )),
            ModelResponse(text="已按回答继续。"),
        ])
    if fixture == "cli-chat":
        # A multi-turn conversation: every Run answers with the next scripted line.
        return ScriptedModel([ModelResponse(text=f"第 {turn} 轮回答。\n\n- 要点 {turn}") for turn in range(1, 41)])
    if fixture == "write":
        return ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "fake-write-1",
                            "apply_patch",
                            {
                                "patch": (
                                    "*** Begin Patch\n"
                                    "*** Add File: approved.txt\n"
                                    "+approved\n"
                                    "*** End Patch\n"
                                )
                            },
                        ),
                    )
                ),
                ModelResponse(text="Fake model completed after the approved write."),
            ]
        )
    if fixture == "shell":
        return ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "fake-shell-1",
                            "run_shell",
                            {"command": "printf desktop-shell-ok", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Fake model completed after the approved command."),
            ]
        )
    if fixture == "network-shell":
        return ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "fake-network-shell-1",
                            "run_shell",
                            {
                                "command": "printf approved-network-shell",
                                "sandboxPermissions": "with_additional_permissions",
                                "additionalPermissions": {
                                    "network": {"enabled": True},
                                },
                                "justification": "Test process recovery during approval",
                            },
                        ),
                    )
                ),
                ModelResponse(text="Fake model completed after network approval."),
            ]
        )
    if fixture != "1":
        return None
    return ScriptedModel(
        [
            ModelResponse(
                tool_calls=(
                    ModelToolCall("fake-read-1", "read_file", {"path": "README.md"}),
                )
            ),
            ModelResponse(text="Fake model completed after reading README.md."),
        ]
    )


def run() -> int:
    configure_stderr_logging()
    server = RuntimeServer(sys.stdout, model=_model_from_environment())

    try:
        while not server.shutting_down:
            raw_line, too_large = read_bounded_line(sys.stdin.buffer)
            if too_large:
                server.send(protocol_error(None, -32600, "Invalid Request"))
                continue
            if not raw_line:
                break

            try:
                message = json.loads(raw_line.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                server.send(protocol_error(None, -32700, "Parse error"))
                continue

            server.dispatch(message)
    finally:
        server.close()

    return 0
