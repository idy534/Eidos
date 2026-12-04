from __future__ import annotations

from typing import Literal

from eidos_runtime.domain.remote_connections import (
    RemoteConnectionInput,
    RemoteConnectionTarget,
    RemoteConnectionId,
)
from eidos_runtime.protocol.methods import MethodRequestDto, MethodResultDto


class RemoteConnectionsListRequest(MethodRequestDto):
    pass


class RemoteConnectionAddRequest(MethodRequestDto):
    connection: RemoteConnectionInput


class RemoteConnectionRequest(MethodRequestDto):
    id: RemoteConnectionId


class RemoteConnectionTestRequest(RemoteConnectionRequest):
    pass


class RemoteConnectionsResponse(MethodResultDto):
    connections: tuple[RemoteConnectionTarget, ...]


class RemoteConnectionTestResponse(MethodResultDto):
    status: Literal["connected"]
