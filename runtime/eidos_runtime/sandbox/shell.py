from __future__ import annotations

from eidos_runtime.infrastructure import host_processes, local_files

import base64
import codecs
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
import os
from pathlib import Path
import selectors
import signal
import stat
import subprocess
import tempfile
import threading
import time
from typing import BinaryIO

from eidos_runtime.domain.shell_environment import ShellEnvironmentPolicy
from eidos_runtime.extensions.skill_access import SkillAccessRecord
from eidos_runtime.infrastructure.mxc_status import MxcProcessStatus
from eidos_runtime.sandbox.dependency_environment import (
    DependencyShellEnvironment,
    apply_dependency_environment,
)
from eidos_runtime.sandbox.host_shell import (
    HOST_SHELL_RESOLVER,
    SHELL_ENVIRONMENT_PROVIDER,
    HostShell,
    HostShellUnavailableError,
)
from eidos_runtime.sandbox.seatbelt import (
    SeatbeltProfile,
    SeatbeltUnavailableError,
)
from eidos_runtime.db.storage import WorkspaceIdentity
from eidos_runtime.runtime.resource_registry import (
    ResourceRegistry,
    RuntimeResourceKind,
)
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.runtime.shell_output_buffer import ShellOutputBuffer
from eidos_runtime.sandbox.permissions import SandboxAttempt, SandboxType
from eidos_runtime.sandbox.windows_mxc import MxcLaunch, MxcUnavailableError, current_mxc_helper
from eidos_runtime.workspace.search_driver import RipgrepBinaryResolver, SearchDriverError


# Retained per stream as a stable head plus the latest tail, so a failure
# summary at the end of long output stays readable through read_tool_output.
MAX_OUTPUT_BYTES = 1024 * 1024
# Live output events are a bounded preview; the final result carries the
# retained output.
LIVE_OUTPUT_PREVIEW_BYTES = 256 * 1024
MAX_OUTPUT_METADATA_BYTES = 9_007_199_254_740_991
TERMINATION_GRACE_SECONDS = 0.5
POST_TERMINATION_DRAIN_SECONDS = 1.0
_HOST_ALTERING_ENV_NAMES = frozenset(
    (
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_ASKPASS",
        "GIT_TERMINAL_PROMPT",
        "GIT_OPTIONAL_LOCKS",
        "GIT_PAGER",
        "PNPM_CONFIG_PM_ON_FAIL",
    )
)


@dataclass(frozen=True)
class ShellLaunchSpec:
    argv: tuple[str, ...]
    cwd: Path
    environment: dict[str, str]
    sandboxed: bool
    shell_kind: str | None = None
    environment_source: str | None = None
    tty: bool = False
    columns: int = 100
    rows: int = 30
    terminal_profile: SeatbeltProfile | None = None
    shell_argv: tuple[str, ...] = ()
    mxc: MxcLaunch | None = None

    def terminal_command(self, device: Path) -> tuple[str, ...]:
        if not self.sandboxed:
            return self.argv
        if self.terminal_profile is None or not self.shell_argv:
            raise ValueError("missing sandboxed terminal launch")
        return tuple(self.terminal_profile.command(self.shell_argv, terminal_device=device))


def run_shell(
    workspace: WorkspaceIdentity,
    command: str,
    cwd: WorkspaceIdentity,
    timeout_seconds: int,
    cancel: threading.Event,
    on_delta: Callable[[str], None],
    resource_registry: ResourceRegistry | None = None,
    owner_id: str = "shell",
    attempt: SandboxAttempt | None = None,
    active_skill_roots: Sequence[Path] = (),
    skill_invocation: SkillAccessRecord | None = None,
    dependency_environment: DependencyShellEnvironment | None = None,
) -> dict[str, object]:
    started = time.monotonic()
    workspace_fd = -1
    cwd_fd = -1
    try:
        workspace_fd = _open_verified_directory(workspace)
        cwd_fd = _open_verified_directory(cwd)
        full_access = attempt is not None and attempt.permissions.full_access
        if not full_access and not any(
            cwd.path == root.path or root.path in cwd.path.parents
            for root in (workspace, *workspace.additional_roots)
        ):
            raise ValueError("shell cwd is outside workspace")
        return _run_verified_shell(
            workspace,
            command,
            cwd,
            timeout_seconds,
            cancel,
            on_delta,
            started,
            resource_registry,
            owner_id,
            attempt,
            active_skill_roots,
            skill_invocation,
            dependency_environment,
        )
    except HostShellUnavailableError:
        return process_start_failed_result(started, skill_invocation=skill_invocation)
    except ShellProcessStartError:
        return process_start_failed_result(started, skill_invocation=skill_invocation)
    except ValueError:
        return workspace_changed_result(
            started, skill_invocation=skill_invocation,
        )
    except (SeatbeltUnavailableError, MxcUnavailableError):
        return sandbox_unavailable_result(started, skill_invocation=skill_invocation)
    finally:
        if cwd_fd >= 0:
            os.close(cwd_fd)
        if workspace_fd >= 0:
            os.close(workspace_fd)


def workspace_changed_result(
    started: float | None = None,
    *,
    skill_invocation: SkillAccessRecord | None = None,
) -> dict[str, object]:
    result = {
        "schemaVersion": 1,
        "toolName": "run_shell",
        "outcome": "error",
        "code": "workspace_identity_changed",
        "summary": (
            "Command was not started because the workspace changed "
            "(termination=not_started)"
        ),
        "data": {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "truncated": False,
            "termination": "not_started",
            "durationMs": (
                0 if started is None
                else max(0, int((time.monotonic() - started) * 1000))
            ),
            "originalBytes": 0,
            "omittedBytes": 0,
        },
        "sideEffectsMayExist": False,
    }
    return _attach_skill_invocation(result, skill_invocation)


def sandbox_unavailable_result(
    started: float | None = None,
    *,
    skill_invocation: SkillAccessRecord | None = None,
) -> dict[str, object]:
    duration_ms = (
        0
        if started is None
        else max(0, int((time.monotonic() - started) * 1000))
    )
    result = {
        "schemaVersion": 1,
        "toolName": "run_shell",
        "outcome": "error",
        "code": "sandbox_unavailable",
        "summary": (
            "Command was not started because the Shell sandbox is unavailable "
            "(termination=not_started)"
        ),
        "data": {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "truncated": False,
            "termination": "not_started",
            "durationMs": duration_ms,
            "originalBytes": 0,
            "omittedBytes": 0,
        },
        "sideEffectsMayExist": False,
    }
    return _attach_skill_invocation(result, skill_invocation)


def process_start_failed_result(
    started: float | None = None,
    *,
    skill_invocation: SkillAccessRecord | None = None,
) -> dict[str, object]:
    duration_ms = (
        0
        if started is None
        else max(0, int((time.monotonic() - started) * 1000))
    )
    result = {
        "schemaVersion": 1,
        "toolName": "run_shell",
        "outcome": "error",
        "code": "process_start_failed",
        "summary": (
            "Command was not started because the host shell is unavailable "
            "(termination=not_started)"
        ),
        "data": {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "truncated": False,
            "termination": "not_started",
            "durationMs": duration_ms,
            "originalBytes": 0,
            "omittedBytes": 0,
        },
        "sideEffectsMayExist": False,
    }
    return _attach_skill_invocation(result, skill_invocation)


class ShellProcessStartError(RuntimeError):
    """Raised for a shell environment or process startup failure."""


class ShellWorkspaceChangedError(ValueError):
    """Raised when a frozen Shell directory identity no longer matches."""


def _effective_shell_environment(
    snapshot_environment: Mapping[str, str],
    shell: HostShell,
) -> dict[str, str]:
    environment = dict(snapshot_environment)
    environment["SHELL"] = str(shell.executable)

    home = _existing_environment_directory(environment.get("HOME"))
    if home is None:
        raise ShellProcessStartError
    environment["HOME"] = str(home)

    temporary = _existing_environment_directory(environment.get("TMPDIR"))
    if temporary is None:
        temporary = _canonical_environment_directory("/tmp")
    if temporary is None:
        raise ShellProcessStartError
    environment["TMPDIR"] = str(temporary)

    path_entries = environment.get("PATH", "").split(os.pathsep)
    try:
        bundled_parent = RipgrepBinaryResolver().resolve().parent.resolve(
            strict=False
        )
    except SearchDriverError:
        bundled_parent = None
    if bundled_parent is not None:
        bundled_parent_text = str(bundled_parent)
        path_entries = [
            entry for entry in path_entries if entry != bundled_parent_text
        ]
        path_entries.append(bundled_parent_text)
    environment["PATH"] = os.pathsep.join(path_entries)
    for name in _HOST_ALTERING_ENV_NAMES:
        environment.pop(name, None)
    return environment


def _existing_environment_directory(value: object) -> Path | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        path = Path(value)
        if not path.is_absolute():
            return None
        canonical = path.resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        return None
    return path if canonical.is_dir() else None


def _canonical_environment_directory(value: str) -> Path | None:
    try:
        path = Path(value)
        if not path.is_absolute():
            return None
        canonical = path.resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        return None
    return canonical if canonical.is_dir() else None


def _run_verified_shell(
    workspace: WorkspaceIdentity,
    command: str,
    cwd: WorkspaceIdentity,
    timeout_seconds: int,
    cancel: threading.Event,
    on_delta: Callable[[str], None],
    started: float,
    resource_registry: ResourceRegistry | None,
    owner_id: str,
    attempt: SandboxAttempt | None,
    active_skill_roots: Sequence[Path],
    skill_invocation: SkillAccessRecord | None,
    dependency_environment: DependencyShellEnvironment | None,
) -> dict[str, object]:
    launch = _prepare_verified_shell_launch(
        workspace,
        command,
        cwd,
        attempt,
        active_skill_roots,
        dependency_environment,
    )
    result = run_shell_process(
        launch,
        timeout_seconds=timeout_seconds,
        cancel=cancel,
        on_delta=on_delta,
        started=started,
        resource_registry=resource_registry,
        owner_id=owner_id,
    )
    return _attach_skill_invocation(result, skill_invocation)


def prepare_shell_launch_for_execution(
    workspace: WorkspaceIdentity,
    command: str,
    cwd: WorkspaceIdentity,
    attempt: SandboxAttempt | None,
    active_skill_roots: Sequence[Path] = (),
    dependency_environment: DependencyShellEnvironment | None = None,
    environment_policy: ShellEnvironmentPolicy | None = None,
    *, tty: bool = False, columns: int = 100, rows: int = 30,
) -> ShellLaunchSpec:
    """Prepare a verified launch without owning the process lifetime."""
    workspace_fd = -1
    cwd_fd = -1
    try:
        workspace_fd = _open_verified_directory(workspace)
        cwd_fd = _open_verified_directory(cwd)
        full_access = attempt is not None and attempt.permissions.full_access
        if not full_access and not any(
            cwd.path == root.path or root.path in cwd.path.parents
            for root in (workspace, *workspace.additional_roots)
        ):
            raise ValueError("shell cwd is outside workspace")
        launch = _prepare_verified_shell_launch(
            workspace,
            command,
            cwd,
            attempt,
            active_skill_roots,
            dependency_environment,
            environment_policy,
        )
        if tty:
            if launch.mxc is not None:
                raise MxcUnavailableError("mxc_pty_unavailable")
            launch = replace(launch, environment={
                **launch.environment, "TERM": "dumb", "NO_COLOR": "1",
                "PAGER": "cat", "GIT_PAGER": "cat",
            })
        return replace(launch, tty=tty, columns=columns, rows=rows)
    finally:
        if cwd_fd >= 0:
            os.close(cwd_fd)
        if workspace_fd >= 0:
            os.close(workspace_fd)


def _prepare_verified_shell_launch(
    workspace: WorkspaceIdentity,
    command: str,
    cwd: WorkspaceIdentity,
    attempt: SandboxAttempt | None,
    active_skill_roots: Sequence[Path],
    dependency_environment: DependencyShellEnvironment | None,
    environment_policy: ShellEnvironmentPolicy | None = None,
) -> ShellLaunchSpec:
    for root in (workspace, *workspace.additional_roots):
        _verify_directory_path(root)
    host_shell = HOST_SHELL_RESOLVER.resolve()
    seatbelt = attempt is None or attempt.sandbox is SandboxType.MACOS_SEATBELT
    mxc = None
    if attempt is not None and attempt.sandbox is SandboxType.WINDOWS_MXC:
        helper = current_mxc_helper()
        if helper is None or host_shell.kind != "powershell":
            raise MxcUnavailableError("mxc_unavailable")
        permissions = attempt.permissions.model_copy(update={
            "active_skill_roots": tuple(dict.fromkeys((
                *attempt.permissions.active_skill_roots, *(str(path) for path in active_skill_roots),
            ))),
        })
        mxc = MxcLaunch(helper, permissions, workspace, cwd)
    if seatbelt:
        fallback_environment = _effective_shell_environment(
            SHELL_ENVIRONMENT_PROVIDER.fallback_environment(host_shell),
            host_shell,
        )
        preflight_profile = _create_seatbelt_profile(
            workspace=workspace,
            environment=fallback_environment,
            attempt=attempt,
            active_skill_roots=active_skill_roots,
        )
        preflight_profile.command([str(host_shell.executable), "-c", ":"])
    snapshot = SHELL_ENVIRONMENT_PROVIDER.get(
        host_shell,
        cwd.path,
        command_wrapper=preflight_profile.command if seatbelt else None,
        **({"environment_policy": environment_policy} if environment_policy is not None else {}),
    )
    environment = _effective_shell_environment(snapshot.environment, host_shell)
    profile = _create_seatbelt_profile(
        workspace=workspace,
        environment=environment,
        attempt=attempt,
        active_skill_roots=active_skill_roots,
    ) if seatbelt else None
    for root in (workspace, *workspace.additional_roots):
        _verify_directory_path(root)
    _verify_directory_path(cwd)
    launch = prepare_shell_launch(
        profile=profile,
        command=command,
        cwd=cwd,
        attempt=attempt,
        shell=host_shell,
        environment=environment,
        environment_source=snapshot.source,
        environment_policy=environment_policy,
        dependency_environment=dependency_environment,
        mxc=mxc,
    )
    return launch


def _create_seatbelt_profile(
    *,
    workspace: WorkspaceIdentity,
    environment: Mapping[str, str],
    attempt: SandboxAttempt | None,
    active_skill_roots: Sequence[Path],
) -> SeatbeltProfile:
    return SeatbeltProfile.create(
        workspace_root=workspace.path,
        sandbox_home=Path(environment["HOME"]),
        sandbox_tmp=Path(environment["TMPDIR"]),
        git_worktree_dir=workspace.git_dir,
        git_common_dir=workspace.git_common_dir,
        effective_permissions=(
            attempt.permissions
            if attempt is not None
            and attempt.sandbox is SandboxType.MACOS_SEATBELT
            else None
        ),
        active_skill_roots=active_skill_roots,
    )


def prepare_shell_launch(
    *,
    profile: SeatbeltProfile | None,
    command: str,
    cwd: WorkspaceIdentity,
    attempt: SandboxAttempt | None,
    shell: HostShell,
    environment: Mapping[str, str],
    environment_source: str | None = None,
    dependency_environment: DependencyShellEnvironment | None = None,
    environment_policy: ShellEnvironmentPolicy | None = None,
    mxc: MxcLaunch | None = None,
) -> ShellLaunchSpec:
    sandbox = attempt.sandbox if attempt is not None else SandboxType.MACOS_SEATBELT
    # zsh and bash support pipefail natively. Keep POSIX sh compatibility.
    shell_argv = [str(shell.executable)]
    if shell.kind == "zsh" and environment_policy is not None and environment_policy.inherit != "all":
        # The captured environment is already filtered. Do not let a second
        # user .zshenv restore variables excluded by core/none inheritance.
        shell_argv.append("-f")
    if shell.kind in {"zsh", "bash"}:
        shell_argv.extend(("-o", "pipefail"))
    execution_command = command
    if shell.kind == "zsh":
        # Run after .zshenv and bypass its aliases without disabling startup files.
        execution_command = "\\builtin \\unsetopt NOMATCH\n" + command
    if shell.kind == "powershell":
        script = (
            "$ProgressPreference = 'SilentlyContinue'\n"
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n"
            "$OutputEncoding = [Console]::OutputEncoding\n" + execution_command
        )
        encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
        shell_argv.extend(("-NoLogo", "-NoProfile", "-EncodedCommand", encoded))
    else:
        shell_argv.extend(("-c", execution_command))
    if sandbox is SandboxType.MACOS_SEATBELT and profile is None:
        raise SeatbeltUnavailableError("sandbox profile is unavailable")
    if sandbox is SandboxType.WINDOWS_MXC:
        if mxc is None:
            raise MxcUnavailableError("mxc_unavailable")
        argv = (str(mxc.helper.path), "run")
    elif sandbox is SandboxType.MACOS_SEATBELT and profile is not None:
        argv = profile.command(shell_argv)
    else:
        argv = shell_argv
    filtered_environment = environment_policy.apply(environment) if environment_policy is not None else dict(environment)
    if shell.kind == "powershell":
        # The Windows loader and side-by-side assemblies need the system root
        # even when the Run selects minimal environment inheritance.
        filtered_environment["SYSTEMROOT"] = str(shell.executable.parents[3])
    return ShellLaunchSpec(
        argv=tuple(argv),
        cwd=cwd.path,
        environment=apply_dependency_environment(
            filtered_environment,
            dependency_environment,
        ),
        sandboxed=sandbox is not SandboxType.NONE,
        shell_kind=shell.kind,
        environment_source=environment_source,
        terminal_profile=profile if sandbox is SandboxType.MACOS_SEATBELT else None,
        shell_argv=tuple(shell_argv),
        mxc=mxc,
    )


def start_shell_pipe(launch: ShellLaunchSpec, *, stdin: int | BinaryIO) -> host_processes.OwnedProcess:
    if launch.mxc is not None:
        return launch.mxc.start(
            launch.shell_argv, launch.environment, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    return host_processes.start(
        launch.argv, cwd=launch.cwd, env=launch.environment,
        stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, hold=True,
    )


def mxc_process_status(process: host_processes.OwnedProcess) -> MxcProcessStatus | None:
    if not host_processes.WINDOWS:
        return None
    from eidos_runtime.infrastructure.windows_processes import MxcJobProcess

    if not isinstance(process, MxcJobProcess):
        return None
    return process.mxc_status() if process.poll() is not None else MxcProcessStatus()


def apply_mxc_status(result: dict[str, object], status: MxcProcessStatus | None) -> dict[str, object]:
    if status is None:
        return result
    data = result["data"]
    assert isinstance(data, dict)
    data["exitCode"] = status.exit_code
    if status.failure_code is not None:
        code = "sandbox_unavailable" if status.failure_code in {"backend_unavailable", "policy_rejected"} else "process_start_failed"
        if status.failure_code == "not_released" and data.get("termination") == "canceled":
            code = "canceled"
        data["termination"] = "not_started"
        result.update(outcome="error", code=code, summary="The command did not start in the Windows sandbox",
                      sideEffectsMayExist=False, reconciliationRequired=False)
    elif status.uncertain:
        if data.get("termination") == "exit":
            data["termination"] = "unknown"
        code = data.get("termination") if data.get("termination") in {"timeout", "canceled"} else "shell_execution_unknown"
        result.update(outcome="error", code=code, summary="Windows sandbox command outcome is unknown",
                      sideEffectsMayExist=True, reconciliationRequired=True)
    return result


def run_shell_process(
    launch: ShellLaunchSpec,
    *,
    timeout_seconds: int,
    cancel: threading.Event,
    on_delta: Callable[[str], None],
    started: float,
    resource_registry: ResourceRegistry | None,
    owner_id: str,
    stdin_bytes: bytes | None = None,
    on_started: Callable[[], None] | None = None,
) -> dict[str, object]:
    # A bounded input file avoids pipe-write deadlocks when a Hook does not read stdin.
    input_file = tempfile.TemporaryFile() if stdin_bytes is not None else None
    try:
        if input_file is not None:
            input_file.write(stdin_bytes)
            input_file.seek(0)
        process = start_shell_pipe(
            launch,
            stdin=input_file if input_file is not None else subprocess.DEVNULL,
        )
    except OSError as error:
        raise ShellProcessStartError from error
    finally:
        if input_file is not None:
            input_file.close()
    selector = host_processes.pipe_selector()
    assert process.stdout is not None and process.stderr is not None
    selector.register(process.stdout, selectors.EVENT_READ, "stdout")
    selector.register(process.stderr, selectors.EVENT_READ, "stderr")
    outputs = {
        "stdout": ShellOutputBuffer(MAX_OUTPUT_BYTES),
        "stderr": ShellOutputBuffer(MAX_OUTPUT_BYTES),
    }
    decoders = {
        stream: codecs.getincrementaldecoder("utf-8")(errors="replace")
        for stream in outputs
    }

    def emit_decoded(stream: str, chunk: bytes, *, final: bool = False) -> None:
        text = decoders[stream].decode(chunk, final=final)
        if text:
            on_delta(text)

    preview_bytes = 0
    observed_bytes = 0
    termination = "exit"
    termination_started_at: float | None = None
    def terminate() -> None:
        if host_processes.WINDOWS:
            host_processes.terminate_tree(process)
        else:
            _terminate_group(process.pid)

    def has_members() -> bool:
        if host_processes.WINDOWS:
            return host_processes.has_members(process)
        return _process_group_exists(process.pid)

    resource = None
    try:
        if on_started is not None:
            on_started()
        if resource_registry is not None:
            resource = resource_registry.register(
                RuntimeResourceKind.SHELL_PROCESS,
                owner_id=owner_id,
                cancel=lambda: terminate(),
                is_quiescent=lambda: not has_members(),
            )
            resource.start()
        if not cancel.is_set():
            host_processes.release(process)
        while selector.get_map() or process.poll() is None:
            if cancel.is_set():
                if termination == "exit":
                    termination = "canceled"
                    termination_started_at = time.monotonic()
                    terminate()
            elif time.monotonic() - started >= timeout_seconds:
                if termination == "exit":
                    termination = "timeout"
                    termination_started_at = time.monotonic()
                    terminate()
            ready = selector.select(timeout=0.1) if selector.get_map() else ()
            if not selector.get_map() and process.poll() is None:
                time.sleep(0.05)
            for key, _mask in ready:
                chunk = os.read(key.fileobj.fileno(), 64 * 1024)
                if not chunk:
                    emit_decoded(key.data, b"", final=True)
                    selector.unregister(key.fileobj)
                    continue
                observed_bytes = min(
                    MAX_OUTPUT_METADATA_BYTES,
                    observed_bytes + len(chunk),
                )
                outputs[key.data].append(chunk)
                preview = chunk[:max(0, LIVE_OUTPUT_PREVIEW_BYTES - preview_bytes)]
                if preview:
                    preview_bytes += len(preview)
                    emit_decoded(key.data, preview)
            if process.poll() is not None and termination == "exit":
                if has_members():
                    if launch.mxc is None:
                        termination = "background_process"
                    if termination_started_at is None:
                        termination_started_at = time.monotonic()
                        terminate()
                elif not selector.get_map():
                    break
            if (
                termination_started_at is not None
                and time.monotonic() - termination_started_at
                >= POST_TERMINATION_DRAIN_SECONDS
            ):
                for key in tuple(selector.get_map().values()):
                    selector.unregister(key.fileobj)
                break
        try:
            returncode = process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            terminate()
            returncode = process.wait(timeout=1)
        mxc_status = mxc_process_status(process)
        if mxc_status is not None and has_members():
            mxc_status = MxcProcessStatus()
    finally:
        selector.close()
        if process.poll() is None or has_members():
            terminate()
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass
        process.stdout.close()
        process.stderr.close()
        host_processes.close_job(process)
        if resource is not None:
            resource.close()
    for stream in outputs:
        emit_decoded(stream, b"", final=True)
    for buffer in outputs.values():
        buffer.finished = True
    stdout = outputs["stdout"].read().text
    stderr = outputs["stderr"].read().text
    truncated = any(buffer.omitted_bytes for buffer in outputs.values())
    retained_bytes = sum(buffer.retained_bytes for buffer in outputs.values())
    hit_fault("shell_modify_then_fail")
    outcome = "success" if returncode == 0 and termination == "exit" else "error"
    code = (
        "ok"
        if outcome == "success"
        else termination
        if termination != "exit"
        else "nonzero_exit"
    )
    data: dict[str, object] = {
        "exitCode": returncode,
        "stdout": stdout,
        "stderr": stderr,
        "truncated": truncated,
        "termination": termination,
        "durationMs": int((time.monotonic() - started) * 1000),
        "originalBytes": observed_bytes,
        "omittedBytes": min(
            MAX_OUTPUT_METADATA_BYTES,
            max(0, observed_bytes - retained_bytes),
        ),
        "shellKind": launch.shell_kind,
        "environmentSource": launch.environment_source,
    }
    if truncated:
        data["truncationReason"] = "output_limit"
    result = {
        "schemaVersion": 1,
        "toolName": "run_shell",
        "outcome": outcome,
        "code": code,
        "summary": (
            "Command completed"
            if outcome == "success"
            else _shell_failure_summary(code, returncode, termination)
        ),
        "data": data,
        "sideEffectsMayExist": True,
    }
    return apply_mxc_status(result, mxc_status)


def _shell_failure_summary(
    code: str,
    returncode: int,
    termination: str,
) -> str:
    if code == "nonzero_exit":
        return f"Command failed (exit code {returncode}; termination={termination})"
    return f"Command did not succeed (termination={termination})"


def _terminate_group(process_group: int) -> None:
    hit_fault("shell_ignore_sigterm")
    try:
        os.killpg(process_group, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    deadline = time.monotonic() + TERMINATION_GRACE_SECONDS
    while time.monotonic() < deadline:
        if not _process_group_exists(process_group):
            return
        time.sleep(0.02)
    try:
        os.killpg(process_group, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        return
    deadline = time.monotonic() + TERMINATION_GRACE_SECONDS
    while time.monotonic() < deadline:
        if not _process_group_exists(process_group):
            return
        time.sleep(0.02)


def _process_group_exists(process_group: int) -> bool:
    try:
        os.killpg(process_group, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _attach_skill_invocation(
    result: dict[str, object],
    invocation: SkillAccessRecord | None,
) -> dict[str, object]:
    if invocation is None:
        return result
    data = result.get("data")
    if not isinstance(data, dict):
        data = {}
        result["data"] = data
    data.update(invocation.result_data())
    return result


def _open_verified_directory(identity: WorkspaceIdentity) -> int:
    try:
        descriptor = local_files.open_directory(identity.path)
    except OSError:
        raise ShellWorkspaceChangedError("workspace_identity_changed") from None
    metadata = os.fstat(descriptor)
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or (metadata.st_dev, metadata.st_ino, metadata.st_uid)
        != (identity.device, identity.inode, identity.owner)
    ):
        os.close(descriptor)
        raise ShellWorkspaceChangedError("workspace_identity_changed")
    return descriptor


def _verify_directory_path(identity: WorkspaceIdentity) -> None:
    descriptor = _open_verified_directory(identity)
    try:
        metadata = os.stat(identity.path, follow_symlinks=False)
        if (
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_uid,
        ) != (identity.device, identity.inode, identity.owner):
            raise ShellWorkspaceChangedError("workspace_identity_changed")
    finally:
        os.close(descriptor)
