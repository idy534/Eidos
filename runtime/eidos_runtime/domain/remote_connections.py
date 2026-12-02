from __future__ import annotations

from ipaddress import IPv6Address
from pathlib import PurePosixPath
import re
from typing import Annotated

from pydantic import Field, field_validator

from eidos_runtime.models import EidosFrozenStrictModel


_HOST_LABEL = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
RemoteConnectionId = Annotated[str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")]


class RemoteEndpoint(EidosFrozenStrictModel):
    name: str = Field(min_length=1, max_length=100)
    host: str = Field(min_length=1, max_length=253)
    username: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_][A-Za-z0-9_.@-]*$")
    port: int = Field(ge=1, le=65535)
    directory: str = Field(min_length=1, max_length=1024)

    @field_validator("host")
    @classmethod
    def validate_host(cls, host: str) -> str:
        if ":" in host and "%" not in host:
            return str(IPv6Address(host))
        if any(_HOST_LABEL.fullmatch(label) is None for label in host.removesuffix(".").split(".")):
            raise ValueError("enter a DNS name or an IP address")
        return host.lower()

    @field_validator("directory")
    @classmethod
    def validate_directory(cls, value: str) -> str:
        has_controls = any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value)
        path = PurePosixPath(value)
        if not path.is_absolute() or value.startswith("//") or ".." in path.parts or has_controls:
            raise ValueError("enter an absolute POSIX directory")
        return str(path)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if value != value.strip() or any(not char.isprintable() for char in value):
            raise ValueError("enter a printable connection name")
        return value


class RemoteConnectionTarget(RemoteEndpoint):
    id: RemoteConnectionId


class RemoteConnectionInput(RemoteEndpoint):
    host_public_key: str = Field(min_length=1, max_length=8192)


class RemoteConnection(RemoteConnectionTarget):
    # The pinned public key is transport configuration. Display and model
    # projections use RemoteConnectionTarget, which has no credential fields.
    host_public_key: str = Field(min_length=1, max_length=8192)
    revoked: bool = False

    def target(self) -> RemoteConnectionTarget:
        return RemoteConnectionTarget.model_validate(
            self.model_dump(exclude={"host_public_key", "revoked"})
        )


class RemoteConnectionUnavailable(ValueError):
    pass
