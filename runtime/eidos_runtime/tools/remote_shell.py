from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from threading import Event
from typing import ClassVar

from pydantic import Field, field_validator

from eidos_runtime.domain.remote_connections import RemoteConnection
from eidos_runtime.models import EidosFrozenStrictModel
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel, RuntimeAsyncTask
from eidos_runtime.infrastructure.remote_ssh import SSHCommandResult, run_remote_command
from eidos_runtime.tools.contracts import result_model
from eidos_runtime.tools.registry import AdapterToolRuntime, ToolProvenance, ToolRegistryEntry, ToolSpec


REMOTE_SHELL_NAME = "run_remote_shell"
REMOTE_COMMAND_TIMEOUT = 120


class RemoteShellInput(EidosFrozenStrictModel):
    command: str = Field(min_length=1, max_length=8192, description="POSIX shell command to run on the bound SSH host.")
    timeout_seconds: int = Field(default=60, ge=1, le=REMOTE_COMMAND_TIMEOUT)

    @field_validator("command")
    @classmethod
    def validate_command(cls, command: str) -> str:
        if not command.strip() or "\x00" in command:
            raise ValueError("invalid remote command")
        return command


class RemoteShellResultData(EidosFrozenStrictModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("exit_code", "stdout", "stderr", "truncated")
    exit_code: int | None = None
    termination: str | None = None
    stdout: str | None = None
    stderr: str | None = None
    truncated: bool | None = None


@dataclass(frozen=True)
class RemoteShellAdapter:
    target: RemoteConnection
    repository: RemoteConnectionRepository
    kernel: RuntimeAsyncKernel

    def execute(self, _arguments: dict[str, object], _cancel: Event) -> dict[str, object]:
        raise RuntimeError("run_remote_shell requires the authorized Run runtime")

    def is_active(self) -> bool:
        return self.repository.is_active(self.target)

    def launch(self, run_id: str, request: RemoteShellInput, cancel: Event) -> RuntimeAsyncTask[SSHCommandResult]:
        return self.kernel.start_task(
            run_remote_command, self.target, request.command, request.timeout_seconds,
            cancel, self.is_active, owner_id=run_id,
        )


@dataclass(frozen=True)
class RemoteShellRuntime(AdapterToolRuntime):
    implementation: RemoteShellAdapter

    def invoke(self, context: object, run_id: str, item: dict[str, object], call: object, cancel: Event) -> object:
        return context.invoke_remote_shell(self.implementation, run_id, item, call, cancel)  # type: ignore[attr-defined]


def remote_shell_entry(adapter: RemoteShellAdapter) -> ToolRegistryEntry:
    target = adapter.target
    spec = ToolSpec.model_validate({
        "name": REMOTE_SHELL_NAME,
        "description": (
            "Run a foreground POSIX shell command on the SSH server selected by the user for this Session. "
            f"Target: {target.username}@{target.host} port {target.port}; starting directory: {target.directory!r}. "
            "Use this tool to read, search, edit or test remote files. Local workspace tools and the local "
            "terminal access this computer's files only. The remote account's OS permissions apply. "
            "Use bounded commands and inspect remote state before deciding what to do after an unknown result. "
            "Never retry a potentially changed action merely because SSH disconnected."
        ),
        "sideEffect": "external",
        "approvalRequired": True,
        "timeoutSeconds": REMOTE_COMMAND_TIMEOUT + 20,
        "inputSchema": RemoteShellInput.model_json_schema(by_alias=True),
        "resultSchema": result_model(RemoteShellResultData).model_json_schema(by_alias=True),
    })
    encoded = json.dumps(spec.model_dump(mode="json", by_alias=True), ensure_ascii=False, sort_keys=True)
    provenance = ToolProvenance.model_validate({
        "kind": "builtin", "sourceId": "eidos.remote-ssh", "sourceVersion": "1",
        "contentHash": hashlib.sha256(encoded.encode()).hexdigest(),
    })
    return ToolRegistryEntry(
        spec, provenance, adapter, RemoteShellInput, RemoteShellResultData,
        runtime=RemoteShellRuntime(adapter, spec, provenance),
    )
