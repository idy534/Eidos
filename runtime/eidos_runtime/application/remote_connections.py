from __future__ import annotations

from threading import Event

from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.infrastructure.remote_ssh import normalize_host_key, run_remote_command
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.protocol.remote_connections import (
    RemoteConnectionAddRequest,
    RemoteConnectionRequest,
    RemoteConnectionsResponse,
    RemoteConnectionTestResponse,
)
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel


class RemoteConnectionsApplication:
    def __init__(self, repository: RemoteConnectionRepository, kernel: RuntimeAsyncKernel) -> None:
        self.repository = repository
        self.kernel = kernel

    def list(self) -> RemoteConnectionsResponse:
        return RemoteConnectionsResponse(connections=self.repository.targets())

    def add(self, request: RemoteConnectionAddRequest) -> RemoteConnectionsResponse:
        try:
            host_key = normalize_host_key(request.connection.host_public_key)
        except ValueError as error:
            raise ApplicationError("SSH_HOST_KEY_INVALID", "invalid SSH host public key") from error
        try:
            self.repository.add(request.connection.model_copy(update={"host_public_key": host_key}))
        except ValueError as error:
            raise ApplicationError("REMOTE_CONNECTION_LIMIT", "too many remote connections") from error
        return self.list()

    def remove(self, request: RemoteConnectionRequest) -> RemoteConnectionsResponse:
        self.repository.revoke(request.id)
        return self.list()

    def test(self, request: RemoteConnectionRequest, cancel: Event) -> RemoteConnectionTestResponse:
        target = self.repository.read(request.id)
        if target is None or target.revoked:
            raise ApplicationError("REMOTE_CONNECTION_UNAVAILABLE")

        task = self.kernel.start_task(
            run_remote_command, target, ":", 4, cancel, lambda: self.repository.is_active(target),
            owner_id=f"ssh-connection-test:{request.id}",
        )
        task.wait()
        result = task.result()
        if result.code != "ok":
            code = "SSH_DIRECTORY_UNAVAILABLE" if result.code == "ssh_command_failed" else result.code.upper()
            raise ApplicationError(code)
        return RemoteConnectionTestResponse(status="connected")
