from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
import logging
from shlex import quote
from threading import Event
from typing import TYPE_CHECKING

import anyio

from eidos_runtime.domain.remote_connections import RemoteConnection

if TYPE_CHECKING:
    import asyncssh


_ASYNCSSH_CONFIGURED = False


def _asyncssh():
    global _ASYNCSSH_CONFIGURED
    import asyncssh

    if not _ASYNCSSH_CONFIGURED:
        # AsyncSSH's connection log includes the full remote command. Eidos records
        # its own bounded tool evidence and stable transport codes.
        asyncssh.set_log_level(logging.CRITICAL + 1)
        _ASYNCSSH_CONFIGURED = True
    return asyncssh

SSH_CONNECT_SECONDS = 8
MAX_REMOTE_OUTPUT_BYTES = 8192


def normalize_host_key(value: str) -> str:
    # Accept one OpenSSH public key line, with an optional comment.
    parts = value.strip().split(maxsplit=2)
    if len(parts) < 2 or len(value.strip().splitlines()) != 1:
        raise ValueError("expected one SSH host public key")
    asyncssh = _asyncssh()
    try:
        key = asyncssh.import_public_key(" ".join(parts[:2]))
    except asyncssh.KeyImportError as error:
        raise ValueError("invalid SSH host public key") from error
    return key.export_public_key("openssh").decode("ascii").strip()


@dataclass(frozen=True)
class SSHCommandResult:
    code: str
    started: bool = False
    exit_status: int | None = None
    exit_signal: str | None = None
    stdout: str = ""
    stderr: str = ""
    output_truncated: bool = False

    @property
    def unknown(self) -> bool:
        return self.started and self.exit_status is None and self.exit_signal is None


@dataclass
class _Output:
    data: bytearray = field(default_factory=bytearray)
    truncated: bool = False

    async def read(self, stream: asyncssh.SSHReader[bytes]) -> None:
        asyncssh = _asyncssh()
        try:
            while chunk := await stream.read(8192):
                remaining = MAX_REMOTE_OUTPUT_BYTES - len(self.data)
                self.data.extend(chunk[:remaining])
                self.truncated |= len(chunk) > remaining
        except (asyncssh.Error, OSError):
            # Buffered output survives transport loss. Only the exit report
            # from the verified SSH channel establishes the command result.
            pass

    def text(self) -> str:
        return self.data.decode("utf-8", errors="replace")


async def _watch_cancel(cancel: Event, scope: anyio.CancelScope) -> None:
    while not cancel.is_set():
        await anyio.sleep(0.05)
    scope.cancel()


async def _stop_process(process: asyncssh.SSHClientProcess[bytes]) -> None:
    if process.returncode is None:
        asyncssh = _asyncssh()
        # The server may ignore the request. The caller still needs an SSH
        # exit report before it can say the command stopped.
        with anyio.move_on_after(0.7):
            try:
                process.terminate()
                await process.wait_closed()
            except (asyncssh.Error, OSError):
                pass


class _StartPrevented(Exception):
    pass


async def run_remote_command(
    target: RemoteConnection,
    command: str,
    timeout_seconds: int,
    cancel: Event,
    still_allowed: Callable[[], bool],
) -> SSHCommandResult:
    asyncssh = _asyncssh()
    agent: asyncssh.SSHAgentClient | None = None
    connection: asyncssh.SSHClientConnection | None = None
    process: asyncssh.SSHClientProcess[bytes] | None = None
    stdout, stderr = _Output(), _Output()
    started = False
    code = "ssh_canceled"

    def authorize_exec() -> asyncssh.SSHClientProcess[bytes]:
        nonlocal process, started
        # AsyncSSH calls the factory after opening the channel, immediately
        # before the exec request when no other channel options are enabled.
        if not still_allowed():
            raise _StartPrevented("ssh_connection_unavailable")
        if cancel.is_set():
            raise _StartPrevented("ssh_canceled")
        process = asyncssh.SSHClientProcess()
        started = True
        return process

    with anyio.CancelScope() as operation:
        async with anyio.create_task_group() as watcher:
            watcher.start_soon(_watch_cancel, cancel, operation)
            try:
                if cancel.is_set():
                    return SSHCommandResult("ssh_canceled")
                if not still_allowed():
                    return SSHCommandResult("ssh_connection_unavailable")
                key = asyncssh.import_public_key(target.host_public_key)
                try:
                    with anyio.fail_after(SSH_CONNECT_SECONDS):
                        agent = await asyncssh.connect_agent()
                        identities = await agent.get_keys()
                except (asyncssh.Error, OSError, ValueError, TimeoutError):
                    return SSHCommandResult("ssh_agent_unavailable")
                if not identities:
                    return SSHCommandResult("ssh_agent_unavailable")
                connection = await asyncssh.connect(
                    target.host, port=target.port, username=target.username,
                    known_hosts=([key], [], [], [], [], [], []),
                    x509_trusted_certs=None, x509_trusted_cert_paths=[],
                    config=None, client_keys=identities, agent_path=None,
                    public_key_auth=True, disable_trivial_auth=True,
                    password_auth=False, kbdint_auth=False, host_based_auth=False,
                    agent_forwarding=False, gss_auth=False, gss_kex=False,
                    connect_timeout=SSH_CONNECT_SECONDS,
                    keepalive_interval=5, keepalive_count_max=2,
                )
                with anyio.fail_after(timeout_seconds):
                    _channel, running_process = await connection.create_session(
                        authorize_exec,
                        f"CDPATH= cd -P {quote(target.directory)} && exec /bin/sh -c {quote(command)}",
                        request_pty=False, encoding=None, env={}, send_env=[], x11_forwarding=False,
                    )
                    running_process.stdin.write_eof()
                    async with anyio.create_task_group() as drains:
                        drains.start_soon(stdout.read, running_process.stdout)
                        drains.start_soon(stderr.read, running_process.stderr)
                        await running_process.wait_closed()
                code = (
                    "ok" if running_process.exit_status == 0 else
                    "ssh_exit_missing" if running_process.returncode is None else
                    "ssh_command_failed"
                )
            except _StartPrevented as error:
                code = str(error)
            except asyncssh.HostKeyNotVerifiable:
                code = "ssh_host_key_mismatch"
            except asyncssh.PermissionDenied:
                code = "ssh_authentication_failed"
            except asyncssh.ChannelOpenError:
                # AsyncSSH can surface a lost channel as an exec refusal. At
                # this point there is no reliable evidence the exec never ran.
                code = "ssh_exec_unconfirmed" if started else "ssh_connection_failed"
            except TimeoutError:
                code = "ssh_timeout"
            except (asyncssh.Error, OSError):
                code = "ssh_disconnected" if started else "ssh_connection_failed"
            finally:
                watcher.cancel_scope.cancel()
                with anyio.CancelScope(shield=True):
                    if process is not None and code in {"ssh_canceled", "ssh_timeout"}:
                        await _stop_process(process)
                    if connection is not None:
                        connection.abort()
                        with anyio.move_on_after(0.25):
                            await connection.wait_closed()
                    if agent is not None:
                        agent.close()
                        with anyio.move_on_after(0.25):
                            await agent.wait_closed()
    exit_status = process.exit_status if process is not None else None
    exit_signal = process.exit_signal if process is not None else None
    return SSHCommandResult(
        code, started=started, exit_status=exit_status if exit_status != -1 else None,
        exit_signal=exit_signal[0][:32] if exit_signal else None,
        stdout=stdout.text(), stderr=stderr.text(),
        output_truncated=stdout.truncated or stderr.truncated,
    )
