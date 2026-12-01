from __future__ import annotations

from eidos_runtime.infrastructure import host_processes, local_files

from dataclasses import dataclass
from enum import StrEnum
import logging
import os
import tempfile
from pathlib import Path
import re
import selectors
from shlex import quote
import shutil
import signal
import stat
import subprocess
import threading
import time
from collections.abc import Collection, Sequence

from eidos_runtime.git.errors import (
    GitBranchOccupiedError,
    GitCheckoutConflictError,
    GitCommandFailedError,
    GitCommandTimeoutError,
    GitConflictError,
    GitIdentityUnavailableError,
    GitMergeConflictError,
    GitRebaseConflictError,
    GitNothingStagedError,
    GitRemoteCanceledError,
    GitRemoteUnsupportedError,
)
from eidos_runtime.git.models import GitOperationState
from eidos_runtime.git.refs import GitRefValidator


DEFAULT_GIT_TIMEOUT_SECONDS = 15.0
DEFAULT_GIT_OUTPUT_BYTES = 128 * 1024
DEFAULT_GIT_PATCH_BYTES = 64 * 1024 * 1024
DEFAULT_GIT_REMOTE_TIMEOUT_SECONDS = 120.0
MAX_UNTRACKED_DIFF_FILES = 200


class GitExecutionProfile(StrEnum):
    OBSERVE = "observe"
    LOCAL_MUTATION = "local_mutation"
    REMOTE = "remote"


class GitEditorPolicy(StrEnum):
    DISABLED = "disabled"
    PRESERVE_COMMIT_MESSAGE = "preserve_commit_message"


@dataclass(frozen=True)
class GitCliResult:
    stdout: bytes
    stderr: bytes
    returncode: int
    stdout_truncated: bool
    stderr_truncated: bool


@dataclass(frozen=True)
class GitCliFileStat:
    path: str
    additions: int
    deletions: int
    stats_incomplete: bool


@dataclass(frozen=True)
class GitTreeChange:
    path: str
    status: str
    old_mode: int
    new_mode: int
    old_object: str | None
    new_object: str | None
    binary: bool
    additions: int
    deletions: int


@dataclass(frozen=True)
class GitCliDiff:
    patch: bytes
    changed_paths: tuple[str, ...]
    truncated: bool
    additions: int
    deletions: int
    stats_incomplete: bool
    file_stats: tuple[GitCliFileStat, ...]


def _native_git_path() -> str:
    if not local_files.WINDOWS:
        return "/usr/bin/git"
    bundle = Path(__file__).resolve().parents[3]
    installed = bundle / "git/cmd/git.exe"
    if installed.is_file():
        return str(installed)
    return str(bundle / "build/windows-runtime/git/cmd/git.exe")


def _windows_ssh_command(git_binary: Path) -> str:
    """Prefer native Windows OpenSSH so OS agent keys work cleanly."""
    system_root = os.environ.get("SYSTEMROOT")
    if system_root:
        native_ssh = Path(system_root) / "System32" / "OpenSSH" / "ssh.exe"
        if native_ssh.is_file():
            return f"{quote(native_ssh.as_posix())} -o BatchMode=yes"
    bundled_ssh = git_binary.parents[1] / "usr/bin/ssh.exe"
    return f"{quote(bundled_ssh.as_posix())} -o BatchMode=yes"


def _validated_windows_ssh_auth_sock(value: str | None) -> str | None:
    """Keep valid Windows OpenSSH named pipes or local agent paths."""
    if not value or "\x00" in value or any(ord(character) < 32 for character in value):
        return None
    if value.startswith("\\\\.\\pipe\\"):
        return value if len(value) > len("\\\\.\\pipe\\") else None
    if value.startswith("//./pipe/"):
        return value if len(value) > len("//./pipe/") else None
    if os.path.exists(value):
        return value
    return None


def _windows_git_environment(binary: Path, editor_policy: GitEditorPolicy) -> dict[str, str]:
    environment = {
        key: value for key in ("SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP")
        if (value := os.environ.get(key))
    }
    root = binary.parents[1]
    environment.update({
        "PATH": os.pathsep.join(str(root / path) for path in ("cmd", "mingw64/bin", "usr/bin")),
        "GIT_CONFIG_SYSTEM": os.devnull,
        "GIT_ASKPASS": "exit 1",
        "GIT_SEQUENCE_EDITOR": "exit 1",
        "GIT_EDITOR": "exit 0" if editor_policy is GitEditorPolicy.PRESERVE_COMMIT_MESSAGE else "exit 1",
    })
    return environment


class HardenedGitRunner:
    """Run one explicitly supplied native Git argv with bounded hardening."""

    def __init__(
        self,
        *,
        git_executable: str | None = None,
        timeout_seconds: float = DEFAULT_GIT_TIMEOUT_SECONDS,
        output_limit_bytes: int = DEFAULT_GIT_OUTPUT_BYTES,
        logger: logging.Logger | None = None,
        user_home: Path | None = None,
    ) -> None:
        if git_executable == "" or timeout_seconds <= 0 or output_limit_bytes < 1:
            raise ValueError("Git runner configuration is invalid")
        self.git_executable = git_executable or _native_git_path()
        self.timeout_seconds = timeout_seconds
        self.output_limit_bytes = output_limit_bytes
        self.logger = logger or logging.getLogger(__name__)
        self.user_home = (user_home or Path.home()).resolve(strict=False)

    def run(
        self,
        args: Sequence[str],
        *,
        cwd: Path,
        operation: str,
        stdin: bytes | None = None,
        output_limit_bytes: int | None = None,
        config_overrides: Sequence[str] = (),
        apply_default_hardening: bool = True,
        allow_returncodes: Collection[int] = (),
        raise_on_truncation: bool = True,
        read_user_global_config: bool = False,
        profile: GitExecutionProfile = GitExecutionProfile.OBSERVE,
        timeout_seconds: float | None = None,
        cancel: threading.Event | None = None,
        editor_policy: GitEditorPolicy = GitEditorPolicy.DISABLED,
        git_index_file: Path | None = None,
        disable_transport: bool = False,
    ) -> GitCliResult:
        if local_files.WINDOWS:
            binary = Path(self.git_executable)
            try:
                metadata = binary.lstat()
                if not stat.S_ISREG(metadata.st_mode) or not local_files.trusted_asset(binary, metadata):
                    raise FileNotFoundError
            except OSError:
                raise GitCommandFailedError(operation, returncode=None) from None
        if not cwd.is_absolute() or not cwd.is_dir():
            raise GitCommandFailedError(operation, returncode=None)
        if any(not isinstance(argument, str) or "\x00" in argument for argument in args):
            raise ValueError("Git argv contains an invalid argument")
        if any(
            not isinstance(argument, str) or "\x00" in argument
            for argument in config_overrides
        ):
            raise ValueError("Git config override contains an invalid argument")
        if git_index_file is not None:
            if (
                not isinstance(git_index_file, Path)
                or not git_index_file.is_absolute()
                or "\x00" in str(git_index_file)
            ):
                raise ValueError("Git index file override is invalid")
        argv = [self.git_executable]
        if apply_default_hardening:
            argv.extend(
                (
                    "-c",
                    f"core.hooksPath={os.devnull}",
                    "-c",
                    "core.fsmonitor=false",
                )
            )
            if profile is not GitExecutionProfile.REMOTE:
                argv.extend(("-c", "credential.helper=", "-c", "core.askPass="))
        argv.extend(config_overrides)
        argv.extend(args)
        environment = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "LANG": "C",
            "LC_ALL": "C",
            "HOME": "/var/empty",
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_PAGER": "cat",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ASKPASS": "/usr/bin/false",
            "GIT_EDITOR": (
                "/usr/bin/true"
                if editor_policy is GitEditorPolicy.PRESERVE_COMMIT_MESSAGE
                else "/usr/bin/false"
            ),
            "GIT_SEQUENCE_EDITOR": "/usr/bin/false",
            "GIT_LITERAL_PATHSPECS": "1",
        }
        if read_user_global_config or profile in {
            GitExecutionProfile.LOCAL_MUTATION,
            GitExecutionProfile.REMOTE,
        }:
            environment["HOME"] = str(self.user_home)
            environment.pop("GIT_CONFIG_GLOBAL")
        if profile is GitExecutionProfile.REMOTE:
            environment["GIT_SSH_COMMAND"] = "/usr/bin/ssh -o BatchMode=yes"
            ssh_auth_sock = _validated_ssh_auth_sock(os.environ.get("SSH_AUTH_SOCK"))
            if ssh_auth_sock is not None:
                environment["SSH_AUTH_SOCK"] = ssh_auth_sock
        if local_files.WINDOWS:
            environment.update(_windows_git_environment(Path(self.git_executable), editor_policy))
            if profile is GitExecutionProfile.REMOTE:
                environment["GIT_SSH_COMMAND"] = _windows_ssh_command(Path(self.git_executable))
                environment["USERPROFILE"] = str(self.user_home)
                win_sock = _validated_windows_ssh_auth_sock(os.environ.get("SSH_AUTH_SOCK"))
                if win_sock is not None:
                    environment["SSH_AUTH_SOCK"] = win_sock
                else:
                    environment.pop("SSH_AUTH_SOCK", None)
        if git_index_file is not None:
            environment["GIT_INDEX_FILE"] = str(git_index_file)
        if disable_transport:
            environment["GIT_ALLOW_PROTOCOL"] = ""
            environment["GIT_NO_LAZY_FETCH"] = "1"
        command_timeout = (
            DEFAULT_GIT_REMOTE_TIMEOUT_SECONDS
            if timeout_seconds is None and profile is GitExecutionProfile.REMOTE
            else self.timeout_seconds
            if timeout_seconds is None
            else timeout_seconds
        )
        if command_timeout <= 0:
            raise ValueError("Git command timeout must be positive")
        started = time.monotonic()
        try:
            process = host_processes.start(
                argv,
                cwd=str(cwd),
                env=environment,
                stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
        except OSError as error:
            self.logger.error(
                "native git operation failed to start",
                extra={"operation": operation},
            )
            raise GitCommandFailedError(operation, returncode=None) from error

        try:
            stdout, stderr, stdout_truncated, stderr_truncated = _communicate_bounded(
                process,
                timeout_seconds=command_timeout,
                output_limit_bytes=(
                    self.output_limit_bytes
                    if output_limit_bytes is None
                    else output_limit_bytes
                ),
                stdin=stdin,
                cancel=cancel,
            )
        except _GitProcessCanceled:
            _terminate_process_group(process)
            _close_process_pipes(process)
            raise GitRemoteCanceledError(operation) from None
        except subprocess.TimeoutExpired:
            _terminate_process_group(process)
            _close_process_pipes(process)
            self.logger.warning(
                "native git operation timed out",
                extra={
                    "operation": operation,
                    "duration": time.monotonic() - started,
                },
            )
            raise GitCommandTimeoutError(operation) from None

        finally:
            host_processes.close_job(process)

        result = GitCliResult(
            stdout=stdout,
            stderr=stderr,
            returncode=process.returncode,
            stdout_truncated=stdout_truncated,
            stderr_truncated=stderr_truncated,
        )
        if (
            raise_on_truncation
            and (result.stdout_truncated or result.stderr_truncated)
        ):
            raise GitCommandFailedError(
                operation,
                returncode=result.returncode,
                stderr=result.stderr.decode("utf-8", errors="replace"),
            )
        if result.returncode not in allow_returncodes and result.returncode != 0:
            self.logger.error(
                "native git operation failed",
                extra={
                    "operation": operation,
                    "returncode": result.returncode,
                },
            )
            raise GitCommandFailedError(
                operation,
                returncode=result.returncode,
                stderr=result.stderr.decode("utf-8", errors="replace"),
            )
        self.logger.debug(
            "native git operation completed",
            extra={
                "operation": operation,
                "duration": time.monotonic() - started,
                "result": "success" if result.returncode == 0 else "allowed",
            },
        )
        return result


class GitCli:
    """Typed adapter for the small set of Git operations owned by Git itself.

    This class does not reconstruct Git state.  It passes patches and command
    output through the hardened process boundary and leaves Git semantics to
    ``/usr/bin/git``.
    """

    def __init__(
        self,
        *,
        runner: HardenedGitRunner | None = None,
        max_untracked_diff_files: int = MAX_UNTRACKED_DIFF_FILES,
    ) -> None:
        if max_untracked_diff_files < 1:
            raise ValueError("Git untracked diff file cap must be positive")
        self._runner = runner or HardenedGitRunner()
        self._max_untracked_diff_files = max_untracked_diff_files

    def worktree_add(
        self,
        repository_root: Path,
        worktree_root: Path,
        branch: str | None,
        base_commit: str,
    ) -> None:
        overrides = filter_config_overrides(self._runner, repository_root)
        add_args = (
            ("--detach", str(worktree_root), base_commit)
            if branch is None
            else ("-b", branch, str(worktree_root), base_commit)
        )
        self._runner.run(
            ("worktree", "add", "--quiet", *add_args),
            cwd=repository_root,
            operation="worktree-add",
            config_overrides=overrides,
        )

    def switch(self, cwd: Path, target: str, *, detach: bool) -> None:
        operation = "worktree-switch-detached" if detach else "worktree-switch-branch"
        options = ("--detach",) if detach else ("--no-guess",)
        try:
            self._runner.run(
                (
                    "switch",
                    "--no-overwrite-ignore",
                    "--no-recurse-submodules",
                    *options,
                    "--",
                    target,
                ),
                cwd=cwd,
                operation=operation,
                config_overrides=(
                    "-c",
                    "checkout.workers=1",
                    *filter_config_overrides(self._runner, cwd),
                ),
                disable_transport=True,
            )
        except GitCommandFailedError as error:
            if error.operation != operation:
                raise
            messages = error.stderr.splitlines()
            occupied_prefix = f"fatal: '{target}' is already "
            if not detach and any(
                line.startswith((
                    occupied_prefix + "used by worktree at ",
                    occupied_prefix + "checked out at ",
                ))
                for line in messages
            ):
                raise GitBranchOccupiedError(
                    operation, returncode=error.returncode
                ) from error
            if any(
                line.startswith((
                    "error: The following untracked working tree files would be overwritten by checkout",
                    "error: Your local changes to the following files would be overwritten by checkout",
                    "error: Updating the following directories would lose untracked files in them",
                ))
                for line in messages
            ):
                raise GitCheckoutConflictError(
                    operation, returncode=error.returncode
                ) from error
            raise

    def clean_destructive(self, worktree_root: Path) -> None:
        self._runner.run(
            ("clean", "-fdx", "--"),
            cwd=worktree_root,
            operation="worktree-destructive-clean",
        )

    def reset_hard(self, worktree_root: Path, head: str) -> None:
        self._runner.run(
            ("reset", "--hard", head),
            cwd=worktree_root,
            operation="worktree-snapshot-reset",
        )

    def status_porcelain(self, cwd: Path) -> bytes:
        result = self._runner.run(
            (
                "status",
                "--porcelain=v1",
                "--no-renames",
                "--untracked-files=all",
                "-z",
                "--",
            ),
            cwd=cwd,
            operation="status",
            config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        )
        return result.stdout

    def stage(self, cwd: Path, paths: Sequence[str]) -> None:
        self._runner.run(
            ("add", "--all", "--", *paths),
            cwd=cwd,
            operation="stage",
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def unstage(self, cwd: Path, paths: Sequence[str]) -> None:
        has_head = (
            self._runner.run(
                ("rev-parse", "--verify", "--quiet", "HEAD"),
                cwd=cwd,
                operation="unstage-head-check",
                allow_returncodes=(1,),
            ).returncode
            == 0
        )
        if has_head:
            self._runner.run(
                ("reset", "HEAD", "--", *paths),
                cwd=cwd,
                operation="unstage",
                profile=GitExecutionProfile.LOCAL_MUTATION,
            )
            return
        self._runner.run(
            ("rm", "--cached", "--quiet", "-r", "--", *paths),
            cwd=cwd,
            operation="unstage",
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def discard(
        self,
        cwd: Path,
        *,
        tracked_paths: Sequence[str],
        untracked_paths: Sequence[str],
    ) -> None:
        if tracked_paths:
            self._runner.run(
                ("checkout", "--", *tracked_paths),
                cwd=cwd,
                operation="discard-tracked",
                profile=GitExecutionProfile.LOCAL_MUTATION,
            )
        if untracked_paths:
            self._runner.run(
                ("clean", "-fd", "--", *untracked_paths),
                cwd=cwd,
                operation="discard-untracked",
                profile=GitExecutionProfile.LOCAL_MUTATION,
            )

    def apply_cached_patch(
        self, cwd: Path, patch: bytes, *, reverse: bool = False
    ) -> None:
        overrides = filter_config_overrides(self._runner, cwd)
        self._runner.run(
            (
                "apply",
                "--cached",
                "--unidiff-zero",
                *(("--reverse",) if reverse else ()),
                "-",
            ),
            cwd=cwd,
            operation="stage-hunk",
            stdin=patch,
            config_overrides=overrides,
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def cached_diff_stat(self, cwd: Path, *, max_bytes: int = 16384) -> str:
        result = self._runner.run(
            ("diff", "--cached", "--stat", "--no-ext-diff", "--no-textconv"),
            cwd=cwd,
            operation="diff-stat",
            config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=max_bytes,
            allow_returncodes=(0, 1),
        )
        return result.stdout.decode("utf-8", errors="replace")

    def cached_diff(self, cwd: Path, *, max_bytes: int) -> tuple[bytes, bool]:
        result = self._runner.run(
            ("diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color"),
            cwd=cwd,
            operation="diff-cached",
            config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=max_bytes,
            raise_on_truncation=False,
        )
        return result.stdout, result.stdout_truncated

    def remote_status(self, cwd: Path):
        from eidos_runtime.git.models import GitRemote, GitRemoteObservation, GitUpstream

        remotes_result = self._runner.run(
            ("remote",), cwd=cwd, operation="remote-list"
        )
        remotes = tuple(
            GitRemote(name=name)
            for name in sorted(
                line for line in _strict_lines(remotes_result.stdout, "remote-list") if line
            )
        )
        if any(not _valid_remote_name(remote.name) for remote in remotes):
            raise GitCommandFailedError("remote-list", returncode=None)
        branch_result = self._runner.run(
            ("symbolic-ref", "--quiet", "--short", "HEAD"),
            cwd=cwd,
            operation="remote-branch",
            allow_returncodes=(1,),
        )
        branch = (
            _single_line(branch_result.stdout, "remote-branch")
            if branch_result.returncode == 0
            else None
        )
        if branch is None:
            return GitRemoteObservation(branch=None, remotes=remotes)
        upstream_result = self._runner.run(
            (
                "for-each-ref",
                "--format=%(upstream:remotename)%00%(upstream:remoteref)",
                "--count=1",
                f"refs/heads/{branch}",
            ),
            cwd=cwd,
            operation="remote-upstream",
        )
        pair = _optional_nul_pair(upstream_result.stdout, "remote-upstream")
        if pair is None or not pair[0] or not pair[1]:
            return GitRemoteObservation(branch=branch, remotes=remotes)
        remote_name, upstream_ref = pair
        if remote_name not in {remote.name for remote in remotes}:
            raise GitCommandFailedError("remote-upstream", returncode=None)
        upstream_branch = upstream_ref.removeprefix("refs/heads/")
        if upstream_branch == upstream_ref or not upstream_branch:
            raise GitCommandFailedError("remote-upstream", returncode=None)
        upstream_commit = self._runner.run(
            ("rev-parse", "--verify", "@{upstream}"),
            cwd=cwd,
            operation="remote-upstream",
            allow_returncodes=(128,),
        )
        if upstream_commit.returncode != 0:
            return GitRemoteObservation(
                branch=branch,
                remotes=remotes,
                upstream=GitUpstream(remote=remote_name, branch=upstream_branch),
            )
        counts = self._runner.run(
            ("rev-list", "--left-right", "--count", "HEAD...@{upstream}"),
            cwd=cwd,
            operation="remote-ahead-behind",
        )
        fields = _single_line(counts.stdout, "remote-ahead-behind").split()
        if len(fields) != 2 or not all(field.isdecimal() for field in fields):
            raise GitCommandFailedError("remote-ahead-behind", returncode=None)
        return GitRemoteObservation(
            branch=branch,
            remotes=remotes,
            upstream=GitUpstream(remote=remote_name, branch=upstream_branch),
            ahead=int(fields[0]),
            behind=int(fields[1]),
        )

    def fetch(self, cwd: Path, remote: str, *, cancel: threading.Event) -> None:
        self.validate_remote_transport(cwd, remote)
        self._runner.run(
            ("fetch", "--", remote),
            cwd=cwd,
            operation="fetch",
            profile=GitExecutionProfile.REMOTE,
            cancel=cancel,
        )

    def merge_upstream_ff_only(self, cwd: Path) -> None:
        self._runner.run(
            ("merge", "--ff-only", "--no-edit", "@{upstream}"),
            cwd=cwd,
            operation="pull-ff-only",
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def operation_state(self, cwd: Path) -> GitOperationState:
        merge_head = self._runner.run(
            ("rev-parse", "--verify", "--quiet", "MERGE_HEAD"),
            cwd=cwd,
            operation="operation-state",
            allow_returncodes=(1,),
        )
        if merge_head.returncode == 0:
            return GitOperationState.MERGE
        for name in ("rebase-merge", "rebase-apply"):
            result = self._runner.run(
                ("rev-parse", "--git-path", name),
                cwd=cwd,
                operation="operation-state",
            )
            value = _single_line(result.stdout, "operation-state")
            path = Path(value)
            if not path.is_absolute():
                path = cwd / path
            if path.exists():
                return GitOperationState.REBASE
        return GitOperationState.NONE

    def merge(self, cwd: Path, target: str) -> None:
        overrides: tuple[str, ...] = ()
        target_is_ancestor = self._is_ancestor(cwd, target, "HEAD")
        head_is_ancestor = self._is_ancestor(cwd, "HEAD", target)
        if not target_is_ancestor and not head_is_ancestor:
            overrides = self._identity_overrides(cwd, "merge")
        result = self._runner.run(
            ("merge", "--no-edit", target),
            cwd=cwd,
            operation="merge",
            config_overrides=overrides,
            profile=GitExecutionProfile.LOCAL_MUTATION,
            allow_returncodes=(1,),
        )
        if result.returncode == 0:
            return
        if self.operation_state(cwd) is GitOperationState.MERGE:
            raise GitMergeConflictError()
        raise GitCommandFailedError(
            "merge", returncode=result.returncode, stderr=result.stderr.decode(
                "utf-8", errors="replace"
            )
        )

    def merge_abort(self, cwd: Path) -> None:
        self._runner.run(
            ("merge", "--abort"),
            cwd=cwd,
            operation="merge-abort",
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def rebase(self, cwd: Path, target: str) -> None:
        overrides: tuple[str, ...] = ()
        if not self._is_ancestor(cwd, target, "HEAD") and not self._is_ancestor(
            cwd, "HEAD", target
        ):
            overrides = self._identity_overrides(cwd, "rebase")
        result = self._runner.run(
            ("rebase", target),
            cwd=cwd,
            operation="rebase",
            config_overrides=overrides,
            profile=GitExecutionProfile.LOCAL_MUTATION,
            allow_returncodes=(1,),
        )
        self._raise_rebase_failure(cwd, result, "rebase")

    def rebase_continue(self, cwd: Path) -> None:
        result = self._runner.run(
            ("rebase", "--continue"),
            cwd=cwd,
            operation="rebase-continue",
            config_overrides=self._identity_overrides(cwd, "rebase-continue"),
            profile=GitExecutionProfile.LOCAL_MUTATION,
            editor_policy=GitEditorPolicy.PRESERVE_COMMIT_MESSAGE,
            allow_returncodes=(1,),
        )
        self._raise_rebase_failure(cwd, result, "rebase-continue")

    def rebase_abort(self, cwd: Path) -> None:
        self._runner.run(
            ("rebase", "--abort"),
            cwd=cwd,
            operation="rebase-abort",
            profile=GitExecutionProfile.LOCAL_MUTATION,
        )

    def _raise_rebase_failure(
        self, cwd: Path, result: GitCliResult, operation: str
    ) -> None:
        if result.returncode == 0:
            return
        if self.operation_state(cwd) is GitOperationState.REBASE:
            raise GitRebaseConflictError(operation)
        raise GitCommandFailedError(
            operation,
            returncode=result.returncode,
            stderr=result.stderr.decode("utf-8", errors="replace"),
        )

    def _identity_overrides(self, cwd: Path, operation: str) -> tuple[str, ...]:
        name = self._commit_identity_value(cwd, "user.name")
        email = self._commit_identity_value(cwd, "user.email")
        if name is None or email is None:
            raise GitIdentityUnavailableError(operation)
        return ("-c", f"user.name={name}", "-c", f"user.email={email}")

    def _is_ancestor(self, cwd: Path, ancestor: str, descendant: str) -> bool:
        result = self._runner.run(
            ("merge-base", "--is-ancestor", ancestor, descendant),
            cwd=cwd,
            operation="merge-graph",
            allow_returncodes=(1,),
        )
        return result.returncode == 0

    def push(
        self,
        cwd: Path,
        remote: str,
        *,
        destination_branch: str,
        set_upstream: bool,
        cancel: threading.Event,
    ) -> None:
        self.validate_remote_transport(cwd, remote)
        args = (
            ("push", "--set-upstream", remote, "HEAD")
            if set_upstream
            else ("push", remote, f"HEAD:{destination_branch}")
        )
        self._runner.run(
            args,
            cwd=cwd,
            operation="push",
            profile=GitExecutionProfile.REMOTE,
            cancel=cancel,
        )

    def remote_branch_head(
        self, cwd: Path, remote: str, branch: str
    ) -> str | None:
        self.validate_remote_transport(cwd, remote)
        GitRefValidator.branch(branch)
        result = self._runner.run(
            ("ls-remote", "--heads", remote, f"refs/heads/{branch}"),
            cwd=cwd,
            operation="remote-branch-head",
            profile=GitExecutionProfile.REMOTE,
        )
        lines = _strict_lines(result.stdout, "remote-branch-head")
        if not lines:
            return None
        if len(lines) != 1:
            raise GitCommandFailedError("remote-branch-head", returncode=None)
        fields = lines[0].split("\t")
        if len(fields) != 2 or fields[1] != f"refs/heads/{branch}":
            raise GitCommandFailedError("remote-branch-head", returncode=None)
        if not re.fullmatch(r"[0-9a-fA-F]{40,64}", fields[0]):
            raise GitCommandFailedError("remote-branch-head", returncode=None)
        return fields[0].lower()

    def validate_remote_transport(self, cwd: Path, remote: str) -> None:
        if not _valid_remote_name(remote):
            raise GitRemoteUnsupportedError()
        custom_transport = self._runner.run(
            ("config", "--get", f"remote.{remote}.vcs"),
            cwd=cwd,
            operation="remote-transport",
            profile=GitExecutionProfile.REMOTE,
            allow_returncodes=(1,),
        )
        if custom_transport.returncode == 0:
            raise GitRemoteUnsupportedError()
        resolved_url = self._runner.run(
            ("remote", "get-url", remote),
            cwd=cwd,
            operation="remote-url",
            profile=GitExecutionProfile.REMOTE,
        )
        _validate_remote_transport(_single_line(resolved_url.stdout, "remote-url"))

    def commit(self, cwd: Path, message: str) -> None:
        conflicts = self._runner.run(
            ("diff", "--cached", "--quiet", "--diff-filter=U", "--"),
            cwd=cwd,
            operation="commit-conflict-check",
            allow_returncodes=(1,),
        )
        if conflicts.returncode == 1:
            raise GitConflictError()
        staged = self._runner.run(
            ("diff", "--cached", "--quiet", "--exit-code", "--"),
            cwd=cwd,
            operation="commit-staged-check",
            allow_returncodes=(1,),
        )
        if staged.returncode == 0:
            raise GitNothingStagedError()
        name = self._commit_identity_value(cwd, "user.name")
        email = self._commit_identity_value(cwd, "user.email")
        if name is None or email is None:
            raise GitIdentityUnavailableError()
        overrides = (
            "-c",
            f"user.name={name}",
            "-c",
            f"user.email={email}",
            *filter_config_overrides(self._runner, cwd),
        )
        self._runner.run(
            ("commit", "--quiet", "--message", message),
            cwd=cwd,
            operation="commit",
            config_overrides=overrides,
        )

    def _commit_identity_value(self, cwd: Path, key: str) -> str | None:
        local = self._config_value(cwd, key, global_scope=False)
        return local if local is not None else self._config_value(
            cwd, key, global_scope=True
        )

    def _config_value(
        self, cwd: Path, key: str, *, global_scope: bool
    ) -> str | None:
        result = self._runner.run(
            (
                "config",
                *(("--global",) if global_scope else ()),
                "--no-includes",
                "--null",
                "--get",
                key,
            ),
            cwd=cwd,
            operation="commit-identity",
            apply_default_hardening=False,
            allow_returncodes=(1,),
            read_user_global_config=global_scope,
        )
        if result.returncode == 1:
            return None
        if not result.stdout.endswith(b"\0") or result.stdout.count(b"\0") != 1:
            raise GitCommandFailedError("commit-identity", returncode=None)
        value = result.stdout[:-1].decode("utf-8", errors="strict")
        return value if value.strip() else None

    def capture_working_tree_patch(
        self,
        cwd: Path,
        *,
        base_commit: str = "HEAD",
        output_limit_bytes: int = DEFAULT_GIT_PATCH_BYTES,
    ) -> bytes:
        patch, truncated = self._capture_patch(
            cwd,
            base_commit=base_commit,
            include_untracked=True,
            output_limit_bytes=output_limit_bytes,
            raise_on_truncation=True,
        )
        if truncated:
            raise GitCommandFailedError(
                "worktree-capture",
                returncode=None,
                stderr="Git patch output exceeds the size limit",
            )
        return patch

    def capture_staged_patch(
        self,
        cwd: Path,
        *,
        base_commit: str = "HEAD",
        output_limit_bytes: int = DEFAULT_GIT_PATCH_BYTES,
    ) -> bytes:
        result = self._runner.run(
            (
                "diff",
                "--binary",
                "--no-ext-diff",
                "--no-textconv",
                "--cached",
                base_commit,
                "--",
            ),
            cwd=cwd,
            operation="worktree-capture-staged",
            config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=output_limit_bytes,
        )
        return result.stdout

    def diff(
        self,
        cwd: Path,
        *,
        base_commit: str,
        include_untracked: bool,
        output_limit_bytes: int,
        path: str | None = None,
    ) -> GitCliDiff:
        untracked: tuple[str, ...] | None = None
        if include_untracked:
            untracked = self.untracked_paths(cwd)
        if (
            include_untracked
            and path is None
            and untracked is not None
            and 0 < len(untracked) <= self._max_untracked_diff_files
        ):
            batched = self._batched_diff_with_temp_index(
                cwd,
                base_commit=base_commit,
                untracked=untracked,
                output_limit_bytes=output_limit_bytes,
            )
            if batched is not None:
                return batched
        patch = self._capture_patch(
            cwd,
            base_commit=base_commit,
            include_untracked=include_untracked,
            output_limit_bytes=output_limit_bytes,
            raise_on_truncation=False,
            path=path,
            untracked=untracked,
        )
        changed_paths = self._changed_paths(
            cwd,
            base_commit=base_commit,
            include_untracked=include_untracked,
            output_limit_bytes=output_limit_bytes,
            path=path,
            untracked=untracked,
        )
        additions, deletions, stats_incomplete, file_stats = self._diff_stats(
            cwd,
            base_commit=base_commit,
            include_untracked=include_untracked,
            path=path,
            untracked=untracked,
        )
        return GitCliDiff(
            patch=patch[0],
            changed_paths=changed_paths,
            truncated=patch[1],
            additions=additions,
            deletions=deletions,
            stats_incomplete=stats_incomplete,
            file_stats=file_stats,
        )

    def _copy_real_index_for_temp_diff(self, cwd: Path, index_path: Path) -> bool:
        """Seed a disposable index from the real one without mutating it."""

        try:
            result = self._runner.run(
                ("rev-parse", "--git-dir"),
                cwd=cwd,
                operation="worktree-diff-temp-index-dir",
                config_overrides=filter_config_overrides(self._runner, cwd),
            )
            git_dir_text = result.stdout.decode("utf-8", errors="strict").strip()
        except (GitCommandFailedError, UnicodeDecodeError, OSError, ValueError):
            return False
        if not git_dir_text or "\x00" in git_dir_text:
            return False
        git_dir = Path(git_dir_text)
        if not git_dir.is_absolute():
            git_dir = cwd / git_dir_text
        try:
            real_index = (git_dir / "index").resolve(strict=False)
            content = real_index.read_bytes()
        except OSError:
            return False
        try:
            with open(index_path, "wb") as stream:
                stream.write(content)
        except OSError:
            return False
        return True

    def _batched_diff_with_temp_index(
        self,
        cwd: Path,
        *,
        base_commit: str,
        untracked: tuple[str, ...],
        output_limit_bytes: int,
    ) -> GitCliDiff | None:
        """Single-shot untracked diff via a disposable index.

        Returns None when the temporary index cannot be built, letting the
        caller fall back to the bounded per-file path. The real index is
        never touched; all reads use GIT_INDEX_FILE in the system temp dir.
        """

        if not untracked:
            return None
        overrides = filter_config_overrides(self._runner, cwd)
        descriptor = -1
        index_path: Path | None = None
        try:
            descriptor, raw_path = tempfile.mkstemp(prefix="eidos-git-index-")
            os.close(descriptor)
            descriptor = -1
            index_path = Path(raw_path)
            if not self._copy_real_index_for_temp_diff(cwd, index_path):
                return None
            for offset in range(0, len(untracked), 100):
                chunk = untracked[offset : offset + 100]
                self._runner.run(
                    ("add", "-N", "--", *chunk),
                    cwd=cwd,
                    operation="worktree-diff-temp-index-add",
                    config_overrides=overrides,
                    git_index_file=index_path,
                )
            patch_result = self._runner.run(
                (
                    "diff",
                    "--binary",
                    "--no-ext-diff",
                    "--no-textconv",
                    base_commit,
                    "--",
                ),
                cwd=cwd,
                operation="worktree-diff",
                config_overrides=overrides,
                output_limit_bytes=output_limit_bytes,
                raise_on_truncation=False,
                git_index_file=index_path,
            )
            names_result = self._runner.run(
                (
                    "diff",
                    "--name-only",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-z",
                    base_commit,
                    "--",
                ),
                cwd=cwd,
                operation="worktree-diff-paths",
                config_overrides=overrides,
                output_limit_bytes=max(
                    output_limit_bytes, DEFAULT_GIT_OUTPUT_BYTES
                ),
                git_index_file=index_path,
            )
            stats_result = self._runner.run(
                (
                    "diff",
                    "--numstat",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-z",
                    base_commit,
                    "--",
                ),
                cwd=cwd,
                operation="worktree-diff-stats",
                config_overrides=overrides,
                output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
                git_index_file=index_path,
            )
        except (GitCommandFailedError, OSError, ValueError):
            return None
        finally:
            if descriptor >= 0:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            if index_path is not None:
                try:
                    os.unlink(index_path)
                except OSError:
                    pass
        try:
            changed_paths = tuple(
                sorted(
                    {
                        os.fsdecode(path)
                        for path in names_result.stdout.split(b"\0")
                        if path
                    }
                )
            )
            file_stats, stats_incomplete = _numstat_file_stats(stats_result.stdout)
        except GitCommandFailedError:
            return None
        additions = sum(stat.additions for stat in file_stats)
        deletions = sum(stat.deletions for stat in file_stats)
        return GitCliDiff(
            patch=patch_result.stdout[:output_limit_bytes],
            changed_paths=changed_paths,
            truncated=patch_result.stdout_truncated,
            additions=additions,
            deletions=deletions,
            stats_incomplete=stats_incomplete,
            file_stats=tuple(
                sorted(file_stats, key=lambda stat: stat.path)
            ),
        )

    def apply_working_tree_patch(
        self,
        cwd: Path,
        *,
        full_patch: bytes,
        staged_patch: bytes,
    ) -> None:
        overrides = filter_config_overrides(self._runner, cwd)
        if full_patch:
            self._runner.run(
                ("apply", "--binary", "--"),
                cwd=cwd,
                operation="worktree-apply",
                stdin=full_patch,
                config_overrides=overrides,
            )
        if staged_patch:
            self._runner.run(
                ("apply", "--binary", "--cached", "--"),
                cwd=cwd,
                operation="worktree-apply-staged",
                stdin=staged_patch,
                config_overrides=overrides,
            )

    def _capture_patch(
        self,
        cwd: Path,
        *,
        base_commit: str,
        include_untracked: bool,
        output_limit_bytes: int,
        raise_on_truncation: bool,
        path: str | None = None,
        untracked: tuple[str, ...] | None = None,
    ) -> tuple[bytes, bool]:
        if output_limit_bytes < 1:
            raise ValueError("Git patch output limit must be positive")
        overrides = filter_config_overrides(self._runner, cwd)
        result = self._runner.run(
            (
                "diff",
                "--binary",
                "--no-ext-diff",
                "--no-textconv",
                base_commit,
                "--",
                *((path,) if path is not None else ()),
            ),
            cwd=cwd,
            operation="worktree-diff",
            config_overrides=overrides,
            output_limit_bytes=output_limit_bytes,
            raise_on_truncation=raise_on_truncation,
        )
        output = bytearray(result.stdout)
        truncated = result.stdout_truncated
        if include_untracked and not truncated:
            candidates = (
                untracked if untracked is not None else self.untracked_paths(cwd)
            )
            if path is not None:
                candidates = (
                    (path,) if path in set(candidates) else ()
                )
            elif len(candidates) > self._max_untracked_diff_files:
                if raise_on_truncation:
                    raise GitCommandFailedError(
                        "worktree-diff",
                        returncode=None,
                        stderr="Git untracked file count exceeds the diff cap",
                    )
                return bytes(output[:output_limit_bytes]), True
            for relative in candidates[: self._max_untracked_diff_files + 1]:
                if path is not None and relative != path:
                    continue
                remaining = output_limit_bytes - len(output)
                if remaining < 1:
                    if raise_on_truncation:
                        raise GitCommandFailedError(
                            "worktree-diff",
                            returncode=None,
                            stderr="Git patch output exceeds the size limit",
                        )
                    truncated = True
                    break
                untracked_patch = self._untracked_patch(
                    cwd,
                    relative,
                    output_limit_bytes=remaining,
                    raise_on_truncation=raise_on_truncation,
                    config_overrides=overrides,
                )
                output.extend(untracked_patch[0])
                if untracked_patch[1]:
                    truncated = True
                    break
        return bytes(output[:output_limit_bytes]), truncated

    def untracked_paths(self, cwd: Path) -> tuple[str, ...]:
        result = self._runner.run(
            (
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
            ),
            cwd=cwd,
            operation="untracked-paths",
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        )
        return tuple(
            sorted(
                os.fsdecode(path)
                for path in result.stdout.split(b"\0")
                if path and path != b".git"
            )
        )

    def gitlink_paths(
        self,
        cwd: Path,
        paths: Sequence[str],
    ) -> tuple[str, ...]:
        if not paths:
            return ()
        result = self._runner.run(
            ("ls-files", "--stage", "-z", "--", *paths),
            cwd=cwd,
            operation="gitlink-paths",
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        )
        gitlinks: list[str] = []
        for record in result.stdout.split(b"\0"):
            if not record:
                continue
            try:
                metadata, raw_path = record.split(b"\t", 1)
                mode = metadata.split(b" ", 1)[0]
            except ValueError as error:
                raise GitCommandFailedError(
                    "gitlink-paths",
                    returncode=None,
                    stderr="Git index output is invalid",
                ) from error
            if mode == b"160000":
                gitlinks.append(os.fsdecode(raw_path))
        return tuple(sorted(set(gitlinks)))

    def _untracked_patch(
        self,
        cwd: Path,
        relative: str,
        *,
        output_limit_bytes: int,
        raise_on_truncation: bool,
        config_overrides: Sequence[str],
    ) -> tuple[bytes, bool]:
        result = self._runner.run(
            (
                "diff",
                "--no-index",
                "--binary",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                "/dev/null",
                relative,
            ),
            cwd=cwd,
            operation="worktree-diff-untracked",
            config_overrides=config_overrides,
            output_limit_bytes=output_limit_bytes,
            allow_returncodes=(1,),
            raise_on_truncation=raise_on_truncation,
        )
        return result.stdout, result.stdout_truncated

    def _changed_paths(
        self,
        cwd: Path,
        *,
        base_commit: str,
        include_untracked: bool,
        output_limit_bytes: int,
        path: str | None = None,
        untracked: tuple[str, ...] | None = None,
    ) -> tuple[str, ...]:
        result = self._runner.run(
            (
                "diff",
                "--name-only",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "-z",
                base_commit,
                "--",
                *((path,) if path is not None else ()),
            ),
            cwd=cwd,
            operation="worktree-diff-paths",
            config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=max(output_limit_bytes, DEFAULT_GIT_OUTPUT_BYTES),
        )
        paths = {os.fsdecode(path) for path in result.stdout.split(b"\0") if path}
        if include_untracked:
            candidates = (
                untracked if untracked is not None else self.untracked_paths(cwd)
            )
            if path is not None:
                candidates = (path,) if path in set(candidates) else ()
            elif len(candidates) > self._max_untracked_diff_files:
                candidates = candidates[: self._max_untracked_diff_files]
            paths.update(
                relative
                for relative in candidates
                if path is None or relative == path
            )
        return tuple(sorted(paths))

    def _diff_stats(
        self,
        cwd: Path,
        *,
        base_commit: str,
        include_untracked: bool,
        path: str | None = None,
        untracked: tuple[str, ...] | None = None,
    ) -> tuple[int, int, bool, tuple[GitCliFileStat, ...]]:
        overrides = filter_config_overrides(self._runner, cwd)
        result = self._runner.run(
            (
                "diff",
                "--numstat",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "-z",
                base_commit,
                "--",
                *((path,) if path is not None else ()),
            ),
            cwd=cwd,
            operation="worktree-diff-stats",
            config_overrides=overrides,
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        )
        file_stats, incomplete = _numstat_file_stats(result.stdout)
        additions = sum(stat.additions for stat in file_stats)
        deletions = sum(stat.deletions for stat in file_stats)
        if not include_untracked:
            return additions, deletions, incomplete, file_stats
        candidates = untracked if untracked is not None else self.untracked_paths(cwd)
        if path is not None:
            candidates = (path,) if path in set(candidates) else ()
        elif len(candidates) > self._max_untracked_diff_files:
            # Over-cap: keep byte-bounded tracked stats and mark incomplete.
            # Full batching via a temporary index is a follow-up; this cap
            # only bounds per-file subprocess count on the observe path.
            return additions, deletions, True, file_stats
        # ponytail: native Git needs one no-index call per untracked file; batch only
        # if measured review latency justifies a more complex temporary-index path.
        for relative in candidates:
            if path is not None and relative != path:
                continue
            untracked = self._runner.run(
                (
                    "diff",
                    "--no-index",
                    "--numstat",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-z",
                    "--",
                    "/dev/null",
                    relative,
                ),
                cwd=cwd,
                operation="worktree-diff-untracked-stats",
                config_overrides=overrides,
                output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
                allow_returncodes=(1,),
            )
            untracked_stats, untracked_incomplete = _numstat_file_stats(untracked.stdout)
            additions += sum(stat.additions for stat in untracked_stats)
            deletions += sum(stat.deletions for stat in untracked_stats)
            file_stats += untracked_stats
            incomplete = incomplete or untracked_incomplete
        return additions, deletions, incomplete, tuple(sorted(file_stats, key=lambda stat: stat.path))


    def worktree_tree(self, cwd: Path) -> str:
        """Write the current files of one worktree as a tree object.

        A copy of the worktree index keeps unchanged files from being hashed
        again; the worktree's own index, HEAD and files stay untouched. The
        tree follows Git's ignore rules and includes untracked files.
        """
        located = self._runner.run(
            ("rev-parse", "--git-path", "index"), cwd=cwd, operation="worktree-tree-index",
        ).stdout.decode("utf-8").strip()
        index = Path(located) if Path(located).is_absolute() else cwd / located
        overrides = filter_config_overrides(self._runner, cwd)
        with tempfile.TemporaryDirectory(prefix="eidos-tree-") as temporary:
            scratch = Path(temporary) / "index"
            if index.is_file():
                # Keep the index mtime: Git re-reads entries modified in the
                # same second as the index ("racily clean"). A fresh mtime
                # would let a same-size rewrite look unchanged.
                shutil.copy2(index, scratch)
            self._runner.run(
                ("add", "-A", "--", "."), cwd=cwd, operation="worktree-tree-add",
                config_overrides=overrides, git_index_file=scratch,
            )
            written = self._runner.run(
                ("write-tree",), cwd=cwd, operation="worktree-tree-write", git_index_file=scratch,
            )
        tree = written.stdout.decode("ascii").strip()
        GitRefValidator.revision(tree)
        return tree

    def pin_object(self, cwd: Path, ref: str, object_id: str) -> None:
        if not ref.startswith("refs/eidos/"):
            raise ValueError("Runtime refs must stay under refs/eidos/")
        GitRefValidator.revision(object_id)
        self._runner.run(("update-ref", ref, object_id), cwd=cwd, operation="runtime-ref-update")

    def unpin_ref(self, cwd: Path, ref: str) -> None:
        if not ref.startswith("refs/eidos/"):
            raise ValueError("Runtime refs must stay under refs/eidos/")
        self._runner.run(("update-ref", "-d", ref), cwd=cwd, operation="runtime-ref-delete")

    def tree_changes(self, cwd: Path, base: str, result: str) -> tuple[GitTreeChange, ...]:
        """List per-path changes between two trees, with Git's binary judgement."""
        GitRefValidator.revision(base)
        GitRefValidator.revision(result)
        overrides = filter_config_overrides(self._runner, cwd)
        raw = self._runner.run(
            ("diff-tree", "-r", "-z", "--no-renames", "--raw", base, result),
            cwd=cwd, operation="tree-changes", config_overrides=overrides,
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        ).stdout
        numstat = self._runner.run(
            ("diff-tree", "-r", "-z", "--no-renames", "--numstat", "--no-ext-diff", "--no-textconv", base, result),
            cwd=cwd, operation="tree-changes-stats", config_overrides=overrides,
            output_limit_bytes=DEFAULT_GIT_PATCH_BYTES,
        ).stdout
        stats = {stat.path: stat for stat in _numstat_file_stats(numstat)[0]}
        records = raw.split(b"\0")
        changes: list[GitTreeChange] = []
        index = 0
        while index + 1 < len(records):
            header, path = records[index], records[index + 1]
            index += 2
            if not header:
                break
            fields = header.lstrip(b":").split(b" ")
            if len(fields) != 5 or not path:
                raise GitCommandFailedError("tree-changes", returncode=None, stderr="Git raw output is invalid")
            old_mode, new_mode, old_object, new_object, status = (field.decode("ascii") for field in fields)
            name = os.fsdecode(path)
            stat_row = stats.get(name)
            changes.append(GitTreeChange(
                path=name, status=status[:1], old_mode=int(old_mode, 8), new_mode=int(new_mode, 8),
                old_object=None if set(old_object) == {"0"} else old_object,
                new_object=None if set(new_object) == {"0"} else new_object,
                binary=stat_row.stats_incomplete if stat_row else False,
                additions=stat_row.additions if stat_row else 0,
                deletions=stat_row.deletions if stat_row else 0,
            ))
        return tuple(changes)

    def show_prefix(self, cwd: Path) -> str:
        """Return cwd relative to its worktree top level, with a trailing slash."""
        return self._runner.run(
            ("rev-parse", "--show-prefix"), cwd=cwd, operation="show-prefix",
        ).stdout.decode("utf-8").strip()

    def object_size(self, cwd: Path, object_id: str) -> int:
        GitRefValidator.revision(object_id)
        size = self._runner.run(("cat-file", "-s", object_id), cwd=cwd, operation="object-size").stdout.strip()
        if not size.isdigit():
            raise GitCommandFailedError("object-size", returncode=None, stderr="Git object size is invalid")
        return int(size)

    def read_blob(self, cwd: Path, object_id: str, *, output_limit_bytes: int) -> bytes:
        GitRefValidator.revision(object_id)
        return self._runner.run(
            ("cat-file", "blob", object_id), cwd=cwd, operation="blob-read",
            output_limit_bytes=output_limit_bytes,
        ).stdout

    def tree_diff(
        self, cwd: Path, base: str, result: str, *, output_limit_bytes: int, path: str | None = None,
    ) -> tuple[bytes, bool]:
        GitRefValidator.revision(base)
        GitRefValidator.revision(result)
        output = self._runner.run(
            ("diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, result, "--",
             *((path,) if path is not None else ())),
            cwd=cwd, operation="tree-diff", config_overrides=filter_config_overrides(self._runner, cwd),
            output_limit_bytes=output_limit_bytes, raise_on_truncation=False,
        )
        return output.stdout, output.stdout_truncated

    def merge_file(self, cwd: Path, current: bytes, base: bytes, other: bytes) -> tuple[bytes, int]:
        """Three-way merge one text file in a scratch directory.

        Returns the merged bytes and Git's conflict count. Nothing is written
        into any worktree; conflict markers stay in the returned bytes only.
        """
        with tempfile.TemporaryDirectory(prefix="eidos-merge-") as temporary:
            root = Path(temporary)
            for name, content in (("current", current), ("base", base), ("other", other)):
                (root / name).write_bytes(content)
            merged = self._runner.run(
                ("merge-file", "-p", "-L", "current", "-L", "base", "-L", "agent",
                 str(root / "current"), str(root / "base"), str(root / "other")),
                cwd=cwd, operation="merge-file",
                output_limit_bytes=max(len(current), len(other)) * 2 + 64 * 1024,
                allow_returncodes=range(1, 128),
            )
        return merged.stdout, merged.returncode

def _numstat_file_stats(output: bytes) -> tuple[tuple[GitCliFileStat, ...], bool]:
    if output and not output.endswith(b"\0"):
        raise GitCommandFailedError(
            "worktree-diff-stats",
            returncode=None,
            stderr="Git numstat output is incomplete",
        )
    incomplete = False
    file_stats: list[GitCliFileStat] = []
    records = output.split(b"\0")
    index = 0
    while index < len(records):
        record = records[index]
        index += 1
        if not record:
            continue
        try:
            added, deleted, path = record.split(b"\t", 2)
        except ValueError as error:
            raise GitCommandFailedError(
                "worktree-diff-stats",
                returncode=None,
                stderr="Git numstat output is invalid",
            ) from error
        if not path:
            if index + 1 >= len(records) or not records[index] or not records[index + 1]:
                raise GitCommandFailedError(
                    "worktree-diff-stats",
                    returncode=None,
                    stderr="Git numstat path output is invalid",
                )
            path = records[index + 1]
            index += 2
        if added == b"-" or deleted == b"-":
            incomplete = True
            file_stats.append(GitCliFileStat(
                path=os.fsdecode(path),
                additions=0,
                deletions=0,
                stats_incomplete=True,
            ))
            continue
        if not added.isdigit() or not deleted.isdigit():
            raise GitCommandFailedError(
                "worktree-diff-stats",
                returncode=None,
                stderr="Git numstat output is invalid",
            )
        file_stats.append(GitCliFileStat(
            path=os.fsdecode(path),
            additions=int(added),
            deletions=int(deleted),
            stats_incomplete=False,
        ))
    return tuple(file_stats), incomplete


def filter_config_overrides(
    runner: HardenedGitRunner,
    cwd: Path,
) -> tuple[str, ...]:
    """Return overrides that disable all configured executable filter stages."""

    result = runner.run(
        (
            "config",
            "--includes",
            "--null",
            "--name-only",
            "--get-regexp",
            r"^filter\..*\.(clean|process|smudge)$",
        ),
        cwd=cwd,
        operation="config-filter-list",
        apply_default_hardening=False,
        allow_returncodes=(1,),
    )
    if result.returncode == 1:
        return ()
    if result.stdout and not result.stdout.endswith(b"\x00"):
        raise GitCommandFailedError(
            "config-filter-list",
            returncode=result.returncode,
            stderr="filter config output is incomplete",
        )
    keys = [os.fsdecode(key) for key in result.stdout.split(b"\x00") if key]
    names: set[str] = set()
    for key in keys:
        match = re.fullmatch(
            r"filter\.([A-Za-z0-9][A-Za-z0-9_.-]*)\.(clean|process|smudge)",
            key,
        )
        if match is None:
            raise GitCommandFailedError(
                "config-filter-list",
                returncode=result.returncode,
                stderr="filter config key is invalid",
            )
        names.add(match.group(1))
    overrides: list[str] = []
    for name in sorted(names):
        overrides.extend(
            (
                "-c",
                f"filter.{name}.clean=",
                "-c",
                f"filter.{name}.process=",
                "-c",
                f"filter.{name}.smudge=",
                "-c",
                f"filter.{name}.required=false",
            )
        )
    return tuple(overrides)


def _communicate_bounded(
    process: subprocess.Popen[bytes],
    *,
    timeout_seconds: float,
    output_limit_bytes: int,
    stdin: bytes | None,
    cancel: threading.Event | None,
) -> tuple[bytes, bytes, bool, bool]:
    selector = host_processes.pipe_selector()
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    truncated = {"stdout": False, "stderr": False}
    streams = {"stdout": process.stdout, "stderr": process.stderr}
    for name, stream in streams.items():
        if stream is not None:
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ, name)
    stdin_offset = 0
    if process.stdin is not None and stdin is not None:
        os.set_blocking(process.stdin.fileno(), False)
        selector.register(process.stdin, selectors.EVENT_WRITE, "stdin")
    deadline = time.monotonic() + timeout_seconds
    try:
        while selector.get_map():
            if cancel is not None and cancel.is_set():
                raise _GitProcessCanceled
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(process.args, timeout_seconds)
            ready = selector.select(min(remaining, 0.05) if cancel is not None else remaining)
            if not ready:
                if cancel is not None:
                    continue
                raise subprocess.TimeoutExpired(process.args, timeout_seconds)
            for key, _ in ready:
                stream = key.fileobj
                if key.data == "stdin":
                    if stdin_offset >= len(stdin or b""):
                        selector.unregister(stream)
                        stream.close()
                        continue
                    try:
                        written = host_processes.write_pipe(
                            stream.fileno(),
                            (stdin or b"")[stdin_offset : stdin_offset + 16 * 1024],
                        )
                    except BlockingIOError:
                        time.sleep(0.01)
                        continue
                    except BrokenPipeError:
                        written = 0
                    stdin_offset += written
                    if stdin_offset >= len(stdin or b"") or written == 0:
                        selector.unregister(stream)
                        stream.close()
                    continue
                chunk = os.read(stream.fileno(), 16 * 1024)
                if not chunk:
                    selector.unregister(stream)
                    stream.close()
                    continue
                buffer = buffers[key.data]
                available = output_limit_bytes - len(buffer)
                if available > 0:
                    buffer.extend(chunk[:available])
                if len(chunk) > max(available, 0):
                    truncated[key.data] = True
        remaining = max(deadline - time.monotonic(), 0)
        try:
            process.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            raise subprocess.TimeoutExpired(process.args, timeout_seconds) from None
    finally:
        selector.close()
    return (
        bytes(buffers["stdout"]),
        bytes(buffers["stderr"]),
        truncated["stdout"],
        truncated["stderr"],
    )


class _GitProcessCanceled(Exception):
    pass


def _validated_ssh_auth_sock(value: str | None) -> str | None:
    if local_files.WINDOWS or not value or "\x00" in value:
        return None
    try:
        metadata = os.stat(value, follow_symlinks=False)
    except OSError:
        return None
    if not stat.S_ISSOCK(metadata.st_mode) or metadata.st_uid != os.getuid():
        return None
    return value


def _strict_lines(output: bytes, operation: str) -> tuple[str, ...]:
    try:
        text = output.decode("utf-8", errors="strict")
    except UnicodeDecodeError as error:
        raise GitCommandFailedError(operation, returncode=None) from error
    if text and not text.endswith("\n"):
        raise GitCommandFailedError(operation, returncode=None)
    return tuple(text.splitlines())


def _single_line(output: bytes, operation: str) -> str:
    lines = _strict_lines(output, operation)
    if len(lines) != 1 or not lines[0]:
        raise GitCommandFailedError(operation, returncode=None)
    return lines[0]


def _optional_nul_pair(output: bytes, operation: str) -> tuple[str, str] | None:
    if not output:
        return None
    if not output.endswith(b"\n") or output.count(b"\n") != 1:
        raise GitCommandFailedError(operation, returncode=None)
    value = output[:-1]
    if value.count(b"\x00") != 1:
        raise GitCommandFailedError(operation, returncode=None)
    try:
        left, right = value.decode("utf-8", errors="strict").split("\x00")
    except UnicodeDecodeError as error:
        raise GitCommandFailedError(operation, returncode=None) from error
    return left, right


def _valid_remote_name(value: str) -> bool:
    return bool(value) and not value.startswith("-") and not any(
        character.isspace() or ord(character) < 32 for character in value
    )


def _validate_remote_transport(url: str) -> None:
    if url.startswith(("https://", "ssh://", "file://")):
        return
    if "://" in url or "::" in url:
        raise GitRemoteUnsupportedError()
    if re.fullmatch(r"(?:[^/@:\s]+@)?[^/:\s]+:.+", url):
        return
    if url and not url.startswith("-"):
        return
    raise GitRemoteUnsupportedError()


def _terminate_process_group(process: subprocess.Popen[bytes]) -> None:
    if host_processes.WINDOWS:
        host_processes.terminate_tree(process)
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        process.wait(timeout=0.5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            try:
                process.kill()
            except ProcessLookupError:
                pass


def _close_process_pipes(process: subprocess.Popen[bytes]) -> None:
    for stream in (process.stdin, process.stdout, process.stderr):
        if stream is not None:
            stream.close()


__all__ = [
    "GitCli",
    "GitCliDiff",
    "GitCliFileStat",
    "GitCliResult",
    "GitExecutionProfile",
    "GitEditorPolicy",
    "HardenedGitRunner",
    "filter_config_overrides",
]
