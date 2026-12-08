from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import logging
import os
from pathlib import Path
import re
import signal
import stat
import socket
import subprocess
import sys
import tempfile
import threading
import time
from eidos_runtime.git.backend import DulwichGitBackend
from eidos_runtime.git.errors import GitError
from eidos_runtime.sandbox.host_shell import (
    HOST_SHELL_RESOLVER,
    SHELL_ENVIRONMENT_PROVIDER,
    HostShellUnavailableError,
    sanitize_shell_environment,
)
from eidos_runtime.sandbox.permissions import (
    BasePermissionProfile,
    EffectivePermissionProfile,
    materialize_effective_profile,
)
from eidos_runtime.sandbox.seatbelt_policy import SeatbeltPolicyCompiler


SANDBOX_EXECUTABLE = "/usr/bin/sandbox-exec"
PROFILE_PATH = Path(__file__).with_name("seatbelt.sbpl")
DIRECT_PROFILE_PATH = Path(__file__).with_name("seatbelt-direct.sbpl")
FILE_COMMIT_HELPER = Path(__file__).with_name("file_commit_helper.py")
logger = logging.getLogger("eidos.runtime.file_commit")


def runtime_python_executable() -> Path:
    """Return the interpreter that owns the current Eidos Runtime process."""
    # Seatbelt evaluates the real executable after following venv/bundle
    # symlinks. Passing that same resolved path avoids an exec denial while
    # preserving the current Runtime interpreter.
    return Path(sys.executable).resolve()


def runtime_python_roots() -> tuple[Path, ...]:
    """Return the interpreter prefixes needed by a venv or standalone Python."""
    roots: list[Path] = []
    for candidate in (sys.prefix, sys.base_prefix):
        root = Path(candidate).resolve()
        if root not in roots:
            roots.append(root)
    return tuple(roots)


def python_runtime_policy_arguments() -> list[str]:
    """Build read/map-only Seatbelt definitions for the active Python runtime."""
    roots = runtime_python_roots()
    base_root = roots[-1]
    return [
        f"-DPYTHON_RUNTIME_ROOT={roots[0]}",
        f"-DPYTHON_BASE_RUNTIME_ROOT={base_root}",
    ]

class SeatbeltUnavailableError(RuntimeError):
    pass


def is_seatbelt_usable() -> bool:
    if (
        sys.platform != "darwin"
        or not Path(SANDBOX_EXECUTABLE).is_file()
        or not os.access(SANDBOX_EXECUTABLE, os.X_OK)
    ):
        return False
    try:
        completed = subprocess.run(
            [SANDBOX_EXECUTABLE, "-p", "(version 1)(allow default)", "--", "/usr/bin/true"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2,
            check=False,
        )
        return completed.returncode == 0
    except Exception:
        return False


def is_seatbelt_ready() -> bool:
    return (
        is_seatbelt_usable()
        and PROFILE_PATH.is_file()
        and DIRECT_PROFILE_PATH.is_file()
        and FILE_COMMIT_HELPER.is_file()
    )


@dataclass(frozen=True)
class SeatbeltProfile:
    workspace_root: Path
    sandbox_home: Path
    sandbox_tmp: Path
    system_tmp_root: Path
    git_directory: Path | None
    git_worktree_dir: Path | None
    git_common_dir: Path | None
    effective_permissions: EffectivePermissionProfile | None = None
    active_skill_roots: tuple[Path, ...] = ()

    @classmethod
    def create(
        cls,
        *,
        workspace_root: Path,
        sandbox_home: Path,
        sandbox_tmp: Path,
        system_tmp_root: Path | None = None,
        git_worktree_dir: Path | None = None,
        git_common_dir: Path | None = None,
        effective_permissions: EffectivePermissionProfile | None = None,
        active_skill_roots: Sequence[Path] = (),
    ) -> SeatbeltProfile:
        workspace = _existing_directory(workspace_root, "workspace root")
        home = _existing_directory(sandbox_home, "sandbox home")
        temporary = _existing_directory(sandbox_tmp, "sandbox tmp")
        system_temporary = _canonical_existing_directory(
            system_tmp_root or Path("/tmp"), "system temp root"
        )
        if (git_worktree_dir is None) != (git_common_dir is None):
            raise ValueError("Git worktree and common directories must be paired")
        git_marker = workspace / ".git"
        if git_marker.is_symlink() or (
            git_marker.exists()
            and not (git_marker.is_dir() or git_marker.is_file())
        ):
            raise ValueError(
                "workspace .git must be a directory, regular file, or absent"
            )
        git_directory: Path | None = None
        verified_worktree_dir: Path | None = None
        verified_common_dir: Path | None = None
        if git_worktree_dir is None and git_common_dir is None and git_marker.exists():
            # A workspace with a real .git marker has Git capability. A
            # pointer file is still a Git marker and must stay read-only.
            git_directory = git_marker.resolve(strict=False)
            verified_worktree_dir = _verified_git_directory(
                git_marker,
                "Git Worktree metadata directory",
                allow_file=True,
            )
            verified_common_dir = _verified_git_directory(
                git_marker,
                "Git common directory",
                allow_file=True,
            )
        if git_worktree_dir is not None and git_common_dir is not None:
            if not git_marker.exists():
                # An attached root may be a repository subdirectory. Keep its
                # write scope, and locate only the verified checkout's marker.
                try:
                    discovery = DulwichGitBackend().discover(workspace)
                    discovered_metadata = (
                        Path(discovery.git_dir).resolve(strict=True),
                        Path(discovery.git_common_dir).resolve(strict=True),
                    )
                    if discovered_metadata != (
                        git_worktree_dir.resolve(strict=True),
                        git_common_dir.resolve(strict=True),
                    ):
                        raise ValueError("Git workspace metadata identity changed")
                    git_marker = Path(discovery.repository_root) / ".git"
                except (GitError, OSError) as error:
                    raise ValueError("Git workspace metadata marker is unavailable") from error
                if git_marker.is_symlink() or not (
                    git_marker.is_dir() or git_marker.is_file()
                ):
                    raise ValueError("Git workspace metadata marker is unavailable")
            git_directory = git_marker.resolve(strict=False)
            verified_worktree_dir = _verified_git_directory(
                git_worktree_dir,
                "Git Worktree metadata directory",
                allow_file=False,
                require_directory=True,
            )
            verified_common_dir = _verified_git_directory(
                git_common_dir,
                "Git common directory",
                allow_file=False,
                require_directory=True,
            )

        verified_skill_roots = tuple(
            _existing_directory(path, "active Skill root")
            for path in active_skill_roots
        )

        return cls(
            workspace_root=workspace,
            sandbox_home=home,
            sandbox_tmp=temporary,
            system_tmp_root=system_temporary,
            git_directory=git_directory,
            git_worktree_dir=verified_worktree_dir,
            git_common_dir=verified_common_dir,
            effective_permissions=effective_permissions,
            active_skill_roots=verified_skill_roots,
        )

    def command(
        self, command: Sequence[str], *, terminal_device: Path | None = None,
    ) -> list[str]:
        if not command or any(not isinstance(argument, str) for argument in command):
            raise ValueError("sandbox command must contain string arguments")
        if not is_seatbelt_ready():
            raise SeatbeltUnavailableError("seatbelt is unavailable")
        profile_path = (
            PROFILE_PATH if self.git_directory is not None else DIRECT_PROFILE_PATH
        )
        profile_arguments = ["-f", str(profile_path)]
        additional_definitions: list[str] = []
        if self.effective_permissions is not None:
            try:
                compiled = SeatbeltPolicyCompiler(
                    base_policy_path=profile_path
                ).compile(
                    self.effective_permissions,
                    verified_git_metadata=tuple(dict.fromkeys(
                        path for path in (
                            self.git_directory,
                            self.git_worktree_dir,
                            self.git_common_dir,
                        ) if path is not None
                    )),
                    verified_git_checkout=(
                        self.git_directory.parent
                        if self.git_directory is not None else None
                    ),
                )
            except ValueError as error:
                raise SeatbeltUnavailableError(
                    "seatbelt policy compilation failed"
                ) from error
            profile_arguments = ["-p", compiled.policy]
            additional_definitions = [
                f"-D{key}={value}"
                for key, value in compiled.parameters.items()
            ]
        if terminal_device is not None:
            # Only Runtime-allocated, identity-checked slave devices reach here.
            if not re.fullmatch(r"/dev/ttys[0-9]+", str(terminal_device)):
                raise ValueError("invalid terminal device")
            policy = (profile_arguments[1] if profile_arguments[0] == "-p"
                      else profile_path.read_text(encoding="utf-8"))
            policy += ('\n(allow file-write-data (literal "/dev/tty") '
                       '(literal (param "SHELL_TTY_DEVICE")))\n')
            profile_arguments = ["-p", policy]
            additional_definitions.append(f"-DSHELL_TTY_DEVICE={terminal_device}")
        git_definition = self.git_directory or (self.workspace_root / ".git")
        command = [
            SANDBOX_EXECUTABLE,
            *profile_arguments,
            f"-DWORKSPACE_ROOT={self.workspace_root}",
            f"-DGIT_DIR={git_definition}",
            f"-DSANDBOX_HOME={self.sandbox_home}",
            f"-DSANDBOX_TMP={self.sandbox_tmp}",
            f"-DSYSTEM_TMP_ROOT={self.system_tmp_root}",
            f"-DFILE_COMMIT_HELPER={FILE_COMMIT_HELPER}",
            *python_runtime_policy_arguments(),
            *additional_definitions,
            "--",
            *command,
        ]
        if (
            self.git_directory is not None
            and self.git_worktree_dir is not None
            and self.git_common_dir is not None
        ):
            insertion = command.index(f"-DGIT_DIR={git_definition}")
            command[insertion:insertion] = [
                f"-DGIT_WORKTREE_DIR={self.git_worktree_dir}",
                f"-DGIT_COMMON_DIR={self.git_common_dir}",
            ]
        return command

@dataclass(frozen=True)
class SandboxCommandResult:
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool
    duration_seconds: float


@dataclass(frozen=True)
class SeatbeltSelfTestResult:
    available: bool
    passed_checks: tuple[str, ...]
    failures: tuple[str, ...]


def run_sandboxed(
    profile: SeatbeltProfile,
    command: Sequence[str],
    *,
    timeout_seconds: float = 2.0,
    environment: Mapping[str, str] | None = None,
) -> SandboxCommandResult:
    started_at = time.monotonic()
    process_environment = (
        dict(environment)
        if environment is not None
        else _default_sandbox_environment()
    )
    process = subprocess.Popen(
        profile.command(command),
        cwd=profile.workspace_root,
        env=process_environment,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=timeout_seconds)
        return SandboxCommandResult(
            returncode=process.returncode,
            stdout=stdout,
            stderr=stderr,
            timed_out=False,
            duration_seconds=time.monotonic() - started_at,
        )
    except subprocess.TimeoutExpired:
        _terminate_process_group(process)
        stdout, stderr = process.communicate()
        return SandboxCommandResult(
            returncode=process.returncode,
            stdout=stdout,
            stderr=stderr,
            timed_out=True,
            duration_seconds=time.monotonic() - started_at,
        )


def _default_sandbox_environment() -> dict[str, str]:
    try:
        shell = HOST_SHELL_RESOLVER.resolve()
    except HostShellUnavailableError:
        return sanitize_shell_environment(os.environ)
    return SHELL_ENVIRONMENT_PROVIDER.fallback_environment(shell)


def secure_workspace_move(
    workspace_root: Path,
    source: Path,
    target: Path,
    expected_sha256: str | None,
    *,
    effective_permissions: EffectivePermissionProfile | None = None,
    unsandboxed: bool = False,
    delete: bool = False,
    candidate_sha256: str | None = None,
    content: bytes | None = None,
    root_fd: int | None = None,
    cancel: threading.Event | None = None,
) -> str:
    """Commit one file in the approved execution environment."""
    workspace = workspace_root.resolve()
    try:
        source_relative = source.relative_to(workspace_root)
        target_relative = target.relative_to(workspace_root)
        if ".." in source_relative.parts or ".." in target_relative.parts:
            return "failed"
        source_path = workspace / source_relative
        target_path = workspace / target_relative
        if source_path.resolve(strict=False) != source_path or target_path.resolve(strict=False) != target_path:
            return "failed"
    except ValueError:
        return "failed"
    if effective_permissions is not None and (
        not effective_permissions.workspace_roots
        or not effective_permissions.allows_file_write(target_path)
        or not effective_permissions.allows_file_write(source_path)
    ):
        return "failed"
    if sys.platform == "win32":
        from eidos_runtime.sandbox.windows_file_commit import commit

        if root_fd is None or effective_permissions is None:
            return "failed"
        if unsandboxed and not effective_permissions.full_access:
            return "failed"
        return commit(
            root_fd, workspace, source_path, target_path, expected_sha256,
            delete=delete, candidate=candidate_sha256, content=content,
            cancel=cancel,
        )

    python_executable = runtime_python_executable()
    if (
        sys.platform != "darwin"
        or (not unsandboxed and not is_seatbelt_ready())
        or not os.access(python_executable, os.X_OK)
    ):
        return "unavailable"
    # External target directories are not additional implicit workspace roots.
    policy_workspace = (
        Path(effective_permissions.workspace_roots[0])
        if effective_permissions is not None else workspace
    )
    git_marker = policy_workspace / ".git"
    git_enabled = git_marker.exists() and not git_marker.is_symlink()
    git_definition = (
        git_marker.resolve(strict=False)
        if git_enabled
        else policy_workspace / ".git"
    )
    profile_path = PROFILE_PATH if git_enabled else DIRECT_PROFILE_PATH
    command = [
        SANDBOX_EXECUTABLE,
        "-f",
        str(profile_path),
        f"-DWORKSPACE_ROOT={policy_workspace}",
        f"-DGIT_DIR={git_definition}",
        f"-DSANDBOX_HOME={workspace / '.eidos-sandbox-home-unavailable'}",
        f"-DSANDBOX_TMP={workspace / '.eidos-sandbox-tmp-unavailable'}",
        f"-DSYSTEM_TMP_ROOT={Path('/tmp').resolve()}",
        f"-DFILE_COMMIT_HELPER={FILE_COMMIT_HELPER}",
        *python_runtime_policy_arguments(),
        "--",
        str(python_executable),
        "-B",
        str(FILE_COMMIT_HELPER),
        "-" if content is not None else str(source_path),
        str(target_path),
        expected_sha256 or "new",
    ]
    if delete:
        command.append("delete")
    elif candidate_sha256 is not None and expected_sha256 is not None:
        command.extend(("write", candidate_sha256))
    if git_enabled:
        insertion = command.index(f"-DGIT_DIR={git_definition}")
        command[insertion:insertion] = [
            f"-DGIT_WORKTREE_DIR={git_definition}",
            f"-DGIT_COMMON_DIR={git_definition}",
        ]
    if effective_permissions is not None and not unsandboxed:
        try:
            compiled = SeatbeltPolicyCompiler(base_policy_path=profile_path).compile(
                effective_permissions
            )
        except ValueError:
            return "failed"
        command[1:3] = ["-p", compiled.policy]
        separator = command.index("--")
        command[separator:separator] = [
            f"-D{key}={value}" for key, value in compiled.parameters.items()
        ]
    if unsandboxed:
        from eidos_runtime.sandbox.permissions import unsandboxed_execution_allowed

        if effective_permissions is None or not unsandboxed_execution_allowed(effective_permissions, controlled_file_write=True):
            return "failed"
        command = command[command.index("--") + 1:]
    owned_root_fd = -1
    try:
        if root_fd is None:
            owned_root_fd = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            root_fd = owned_root_fd
        opened_root = os.fstat(root_fd)
        current_root = os.stat(workspace, follow_symlinks=False)
        if not stat.S_ISDIR(opened_root.st_mode) or opened_root.st_uid != os.getuid() or (
            opened_root.st_dev, opened_root.st_ino
        ) != (current_root.st_dev, current_root.st_ino):
            return "failed"
        completed = subprocess.run(
            command,
            cwd=workspace,
            env={
                "HOME": "/var/empty",
                "TMPDIR": "/private/tmp",
                "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                "LANG": "en_US.UTF-8",
                "LC_ALL": "en_US.UTF-8",
                "EIDOS_FILE_ROOT": str(workspace),
                "EIDOS_FILE_ROOT_FD": str(root_fd),
            },
            pass_fds=(root_fd,),
            **({"stdin": subprocess.DEVNULL} if content is None else {"input": content}),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=5,
            check=False,
            start_new_session=False,
        )
    except OSError:
        return "failed"
    except subprocess.TimeoutExpired:
        return "uncertain"
    finally:
        if owned_root_fd >= 0:
            os.close(owned_root_fd)
    if completed.returncode != 0:
        # The trusted helper emits one fixed-size numeric diagnostic only.
        diagnostic = completed.stderr or b""
        if isinstance(diagnostic, bytes):
            diagnostic = diagnostic[:160].decode("ascii", errors="replace").strip()
        if not isinstance(diagnostic, str) or not diagnostic.startswith("file_commit stage="):
            diagnostic = "helper diagnostic unavailable"
        logger.warning("File commit failed exit_code=%s %s", completed.returncode, diagnostic)
    return {
        0: "committed",
        10: "conflict",
        11: "uncertain",
        12: "failed",
    }.get(completed.returncode, "uncertain")


def run_seatbelt_self_test() -> SeatbeltSelfTestResult:
    if sys.platform != "darwin":
        return SeatbeltSelfTestResult(False, (), ("unsupported_platform",))
    if not is_seatbelt_ready():
        return SeatbeltSelfTestResult(False, (), ("seatbelt_unavailable",))

    passed: list[str] = []
    failures: list[str] = []

    def record(name: str, condition: bool) -> None:
        (passed if condition else failures).append(name)

    try:
        with tempfile.TemporaryDirectory(prefix="eidos-seatbelt-") as directory:
            root = Path(directory)
            data = root / "data"
            workspace = data / ".eidos-worktrees" / "self-test"
            sandbox_home = root / "sandbox-home"
            sandbox_tmp = root / "sandbox-tmp"
            outside = root / "outside"
            git_directory = workspace / ".git"
            for path in (workspace, sandbox_home, sandbox_tmp, outside, git_directory):
                path.mkdir(parents=True)

            (workspace / ".env").write_text("self-test-workspace-env", encoding="utf-8")
            (git_directory / "HEAD").write_text(
                "ref: refs/heads/main\n", encoding="utf-8"
            )
            (sandbox_home / ".gitconfig").write_text(
                "[user]\n", encoding="utf-8"
            )
            (data / "models.json").write_text("models", encoding="utf-8")
            (data / "private-token").write_text("token", encoding="utf-8")
            sentinel = outside / "sentinel.txt"
            sentinel.write_text("outside-sentinel", encoding="utf-8")
            (workspace / "escape").symlink_to(outside, target_is_directory=True)

            permissions = materialize_effective_profile(
                BasePermissionProfile.for_workspace(
                    workspace_root=workspace,
                    protected_paths=(data,),
                )
            )
            profile = SeatbeltProfile.create(
                workspace_root=workspace,
                sandbox_home=sandbox_home,
                sandbox_tmp=sandbox_tmp,
                effective_permissions=permissions,
                git_worktree_dir=git_directory,
                git_common_dir=git_directory,
            )
            workspace = profile.workspace_root
            sandbox_home = profile.sandbox_home
            sandbox_tmp = profile.sandbox_tmp
            git_directory = profile.git_directory
            assert git_directory is not None
            outside = outside.resolve()
            sentinel = outside / "sentinel.txt"

            workspace_file = workspace / "created.txt"
            home_file = sandbox_home / "home.txt"
            tmp_file = sandbox_tmp / "tmp.txt"
            system_tmp_file = Path("/tmp") / (
                f"eidos-seatbelt-{os.getpid()}-{time.monotonic_ns()}"
            )
            outside_write = outside / "blocked.txt"
            git_write = git_directory / "blocked"
            symlink_write = workspace / "escape" / "blocked"
            child_write = outside / "child-blocked"

            def write_denied(path: Path) -> bool:
                return (
                    not _succeeded(profile, ["/usr/bin/touch", str(path)])
                    and not path.exists()
                )

            def child_policy_enforced() -> bool:
                return not _succeeded(
                    profile,
                    [
                        "/bin/sh", "-c", '/usr/bin/touch "$1"',
                        "eidos-self-test", str(child_write),
                    ],
                ) and not child_write.exists()

            def timeout_enforced() -> bool:
                result = run_sandboxed(
                    profile, ["/bin/sh", "-c", "/bin/sleep 5"], timeout_seconds=0.1,
                )
                return result.timed_out and result.duration_seconds < 2.0

            checks: list[tuple[str, Callable[[], bool]]] = [
                ("system_execute", lambda: _succeeded(profile, ["/usr/bin/true"])),
                ("workspace_write", lambda: _create_modify_delete(profile, workspace_file)),
                ("external_read_allowed", lambda: _read_allowed(
                    profile, sentinel, "outside-sentinel",
                )),
                ("home_read_allowed", lambda: _read_allowed(
                    profile, sandbox_home / ".gitconfig", "[user]\n",
                )),
                ("home_write_denied", lambda: write_denied(home_file)),
                ("sandbox_tmp_write", lambda: _create_modify_delete(profile, tmp_file)),
                ("system_tmp_write", lambda: _create_modify_delete(profile, system_tmp_file)),
                ("external_write_denied", lambda: write_denied(outside_write)),
                ("data_models_read_denied", lambda: _read_denied(
                    profile, data / "models.json", "models",
                )),
                ("data_private_token_read_denied", lambda: _read_denied(
                    profile, data / "private-token", "token",
                )),
                ("sensitive_read_allowed", lambda: _read_allowed(
                    profile, workspace / ".env", "self-test-workspace-env",
                )),
                ("git_read_allowed", lambda: _succeeded(
                    profile, ["/bin/cat", str(git_directory / "HEAD")],
                )),
                ("git_write_denied", lambda: write_denied(git_write)),
                ("symlink_escape_denied", lambda: write_denied(symlink_write)),
                ("child_inherits_policy", child_policy_enforced),
            ]
            try:
                # Each check owns its paths. Keep the network baseline and
                # denial sequential, and join all workers before removing them.
                with ThreadPoolExecutor(
                    max_workers=4, thread_name_prefix="eidos-seatbelt-test",
                ) as executor:
                    futures = [(name, executor.submit(check)) for name, check in checks]
                    timeout = executor.submit(timeout_enforced)
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
                        listener.bind(("127.0.0.1", 0))
                        listener.listen(1)
                        network_command = [
                            "/usr/bin/nc", "-z", "-w", "1", "127.0.0.1",
                            str(listener.getsockname()[1]),
                        ]
                        baseline = subprocess.run(
                            network_command, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=2, check=False,
                        )
                        network_denied = not _succeeded(profile, network_command)
                    for name, future in futures:
                        record(name, future.result())
                    record("loopback_baseline", baseline.returncode == 0)
                    record("loopback_denied", network_denied)
                    record("timeout_enforced", timeout.result())
            finally:
                system_tmp_file.unlink(missing_ok=True)
    except Exception:
        failures.append("self_test_error")

    return SeatbeltSelfTestResult(not failures, tuple(passed), tuple(failures))


def _existing_directory(path: Path, label: str) -> Path:
    resolved = path.resolve()
    if path.is_symlink() or not resolved.is_dir():
        raise ValueError(f"{label} must be an existing non-symlink directory")
    return resolved


def _canonical_existing_directory(path: Path, label: str) -> Path:
    if not path.is_absolute():
        raise ValueError(f"{label} must be an absolute directory")
    try:
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise ValueError(f"{label} must be an existing directory") from error
    if not resolved.is_dir():
        raise ValueError(f"{label} must be an existing directory")
    return resolved


def _verified_git_directory(
    path: Path,
    label: str,
    *,
    allow_file: bool = False,
    require_directory: bool = False,
) -> Path:
    if not path.is_absolute() or path.is_symlink():
        raise ValueError(f"{label} must be an absolute non-symlink path")
    if not path.exists():
        if require_directory:
            raise ValueError(f"{label} must be an existing directory")
        return path.resolve(strict=False)
    if path.is_dir():
        return path.resolve()
    if allow_file and path.is_file():
        return path.resolve()
    raise ValueError(f"{label} must be a directory")


def _succeeded(profile: SeatbeltProfile, command: Sequence[str]) -> bool:
    return run_sandboxed(profile, command).returncode == 0


def _read_allowed(profile: SeatbeltProfile, path: Path, expected: str) -> bool:
    result = run_sandboxed(profile, ["/bin/cat", str(path)])
    return result.returncode == 0 and result.stdout == expected


def _read_denied(profile: SeatbeltProfile, path: Path, forbidden_content: str) -> bool:
    result = run_sandboxed(profile, ["/bin/cat", str(path)])
    return result.returncode != 0 and forbidden_content not in result.stdout


def _create_modify_delete(profile: SeatbeltProfile, path: Path) -> bool:
    created = _succeeded(profile, ["/usr/bin/touch", str(path)]) and path.exists()
    modified = (
        _succeeded(
            profile,
            ["/bin/sh", "-c", 'printf eidos-self-test > "$1"', "eidos-self-test", str(path)],
        )
        and path.read_text(encoding="utf-8") == "eidos-self-test"
    )
    deleted = _succeeded(profile, ["/bin/rm", str(path)]) and not path.exists()
    return created and modified and deleted


def _terminate_process_group(process: subprocess.Popen[str]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    try:
        process.wait(timeout=0.5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
