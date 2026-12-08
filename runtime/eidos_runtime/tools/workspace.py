from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from dataclasses import dataclass, replace
import difflib
import errno
import hashlib
import logging
import os
from pathlib import Path
import stat
import threading
import time
from contextlib import contextmanager
from typing import Callable, Iterator, Literal
import uuid
import json

from pydantic import BaseModel, ValidationError

from eidos_runtime.file_limits import (
    MAX_FILE_BYTES as MAX_EDIT_FILE_BYTES, MAX_PATCH_WORKING_BYTES, MAX_PATCH_RESULT_BYTES, tool_result_limit,
)
from eidos_runtime.protocol.schemas import ToolResultDto
from eidos_runtime.repo_intelligence.syntax import syntax_errors
from eidos_runtime.sandbox.sensitive import SensitiveScanError, default_scanner
from eidos_runtime.db.storage import WorkspaceIdentity
from eidos_runtime.sandbox.seatbelt import secure_workspace_move
from eidos_runtime.sandbox.permissions import EffectivePermissionProfile, FileSystemAccessMode
from eidos_runtime.sandbox.workspace_index import (
    WorkspaceIndex,
    WorkspaceIndexIncomplete,
)
from eidos_runtime.workspace.discovery_scope import (
    DiscoveryScopeError,
    WorkspaceDiscoveryScope,
)
from eidos_runtime.workspace.codex_patch import (
    AddFile,
    DeleteFile,
    MAX_PATCH_BYTES,
    PatchError as CodexPatchError,
    format_patch_error,
    UpdateFile,
    apply_update,
    patch_grammar,
    parse_patch,
)
from eidos_runtime.workspace.search_driver import (
    MAX_RG_PREVIEW_CHARACTERS,
    RipgrepFileEnumerator,
    RipgrepSearchDriver,
    SearchDriverError,
    WorkspaceSearchDriver,
    WorkspaceSearchRequest,
    WorkspaceSearchResult,
)
from eidos_runtime.workspace.reader import WorkspacePathError, WorkspaceReader
from eidos_runtime.tools.registry import (
    ShellToolRuntime,
    ToolProvenance,
    ToolRegistry,
    ToolRegistryEntry,
    ToolSpec,
)
from eidos_runtime.model.client import CustomToolFormat
from eidos_runtime.tools.contracts import (
    ApplyPatchInput,
    ApplyPatchResultData,
    ListFilesInput,
    ListFilesResultData,
    ReadFileInput,
    ReadFileRangeInput,
    ReadFileRangeResultData,
    ReadFileResultData,
    RunShellInput,
    RunShellResultData,
    WriteStdinInput,
    WriteStdinResultData,
    ControlShellInput,
    ControlShellResultData,
    SearchTextInput,
    SearchTextWaitInput,
    SearchTextResultData,
    result_model,
)


logger = logging.getLogger("eidos.runtime")

MAX_FILE_BYTES = 256 * 1024
MAX_READ_FILE_BYTES = MAX_EDIT_FILE_BYTES
MAX_FILE_CHANGE_BYTES = MAX_EDIT_FILE_BYTES
MAX_DIFF_BYTES = MAX_PATCH_WORKING_BYTES
TOOL_DEADLINE_SECONDS = 15.0
SEARCH_LIFETIME_SECONDS = 600.0
MAX_ACTIVE_SEARCHES = 4
MAX_RETAINED_SEARCHES = 16
SHELL_PREFLIGHT_DEADLINE_SECONDS = 10.0
_PROTECTED_WORKSPACE_METADATA_NAMES = frozenset({".git", ".agents", ".eidos"})


class ToolCancelled(RuntimeError):
    pass


@dataclass(frozen=True)
class FileChange:
    path: str
    content: bytes
    base_sha256: str | None
    mode: int
    diff: str
    delete: bool = False
    kind: Literal["add", "update", "delete", "move"] = "update"
    old_content: bytes | None = None
    old_path: str | None = None
    new_path: str | None = None
    create_missing_parent: bool = False
    destination_base_sha256: str | None = None
    destination_mode: int = 0o644
    destination_old_content: bytes | None = None


@dataclass(frozen=True)
class AppliedPatchChange:
    path: str
    kind: Literal["add", "update", "delete", "move"]
    old_path: str | None = None
    new_path: str | None = None
    old_content: str | None = None
    new_content: str | None = None

    def as_dict(self) -> dict[str, object]:
        value: dict[str, object] = {
            "path": self.path,
            "kind": self.kind,
        }
        if self.old_path is not None:
            value["oldPath"] = self.old_path
        if self.new_path is not None:
            value["newPath"] = self.new_path
        return value


@dataclass(frozen=True)
class AppliedPatchDelta:
    changes: tuple[AppliedPatchChange, ...] = ()

    def append(self, change: AppliedPatchChange) -> "AppliedPatchDelta":
        return AppliedPatchDelta((*self.changes, change))

    def as_dicts(self) -> list[dict[str, object]]:
        return [change.as_dict() for change in self.changes]


@dataclass(frozen=True)
class PreparedPatch:
    changes: tuple[FileChange, ...]
    diff: str

    @property
    def path(self) -> str:
        return self.changes[0].path if self.changes else "."

    @property
    def base_sha256(self) -> str | None:
        return self.changes[0].base_sha256 if len(self.changes) == 1 else None


@dataclass(frozen=True)
class ResolvedAuthorizedPath:
    root: Path
    relative_path: str
    authority: Literal["workspace", "project_root", "active_skill", "full_access"]
    writable: bool


@dataclass
class _SearchSession:
    session_id: str
    resolved: ResolvedAuthorizedPath
    cancel: threading.Event
    done: threading.Event
    thread: threading.Thread | None = None
    result: WorkspaceSearchResult | None = None
    error: SearchDriverError | DiscoveryScopeError | WorkspacePathError | None = None
    request: tuple[str, bool, tuple[str, ...], int] | None = None


# Function fallback has no grammar constraint, so its description carries a
# compact but complete Patch protocol. The custom/FREEFORM transport adds its
# own wrapping below so a function model never receives FREEFORM
# instructions and a custom model never receives JSON field instructions.
_APPLY_PATCH_DESCRIPTION = (
    "Edit files using Codex Patch. Pass the complete patch text in `patch`. "
    "Patch format: start with `*** Begin Patch` and end with `*** End Patch`. "
    "Use `*** Add File: path`, `*** Update File: path`, or `*** Delete File: path`. "
    "For updates, use `@@` hunks with exact surrounding context. "
    "Prefix unchanged lines with a space, removed lines with `-`, and added lines with `+`. "
    "Use `*** Move to: path` after an Update File header when renaming. "
    "Multiple files and hunks are allowed. "
    "Read the relevant current lines before editing and copy update context exactly. "
    "Example:\n*** Begin Patch\n*** Update File: app.py\n@@\n def f():\n"
    "-    return old\n+    return new\n*** End Patch"
)


_RUN_SHELL_DESCRIPTION = (
    "Run a command in a separate shell process. "
    "The working directory defaults to the current Run's workspace. "
    "Set cwd to start in another directory. "
    "Return output or a sessionId for ongoing interaction. "
    "Use tty=true for commands that need a terminal; PIPE is the default. "
    "run_shell waits for the command like a terminal, up to two minutes by default. A PIPE command still running "
    "then continues in the background: Runtime delivers its result when it exits, so do not poll, read or sleep to "
    "wait for it; continue with independent work or reply briefly without tool calls, and this Run resumes then. "
    "Use write_stdin to send input, and control_shell to resize or stop the command. "
    "A service may run in the foreground or with &: background processes stay in the returned session "
    "until they exit, control_shell terminates them, or the Run ends. "
    "Do not detach with setsid or daemon modes; detached processes leave Run ownership. "
    "Read saved output with read_tool_output using outputCallId, not sessionId. "
    "zsh/bash pipelines use pipefail; use && for dependent stages and check their results. "
    "Install missing dependencies only in isolated workspace environments, never in Eidos, "
    "its bundled runtime or a global interpreter. Keep TLS certificate verification enabled."
)
if local_files.WINDOWS:
    # MXC ends the container's process tree when the foreground command exits.
    _RUN_SHELL_DESCRIPTION += (
        " In the Windows sandbox, background processes stop when the command exits, "
        "so keep a service as the foreground command."
    )


_BUILTIN_CONTRACTS = (
    ("list_files", "List regular files when the task requires locating a path. Use a known path directly with read_file. The scope is the workspace or an active Skill directory.", "none", False, 15, "parallel", ListFilesInput, ListFilesResultData, "list_files"),
    ("read_file", "Read a UTF-8 text file when its content is needed. Call this directly for a known path. The file must be in the current permitted scope, including active Skill roots. For truncated results, continue with read_file_range. Read relevant current content before preparing changes.", "none", False, 5, "parallel", ReadFileInput, ReadFileResultData, "read_file"),
    ("read_file_range", "Read an inclusive line range from a UTF-8 text file. Use this for known relevant lines or to continue a truncated read_file result.", "none", False, 5, "parallel", ReadFileRangeInput, ReadFileRangeResultData, "read_file_range"),
    ("search_text", "Find relevant text across workspace or active Skill files. Use includeGlobs for filename filters. Read a known required file directly instead of searching for it again. Continue an ongoing search with search_text_wait using its returned session identifier.", "none", False, 35, "parallel", SearchTextInput, SearchTextResultData, "search_text"),
    ("search_text_wait", "Wait for additional results from a running search_text session.", "none", False, 65, "single", SearchTextWaitInput, SearchTextResultData, "search_text"),
    ("apply_patch", _APPLY_PATCH_DESCRIPTION, "workspace", False, 120, "single", ApplyPatchInput, ApplyPatchResultData, "file_change"),
    ("run_shell", _RUN_SHELL_DESCRIPTION, "shell", False, 600, "single", RunShellInput, RunShellResultData, "run_shell"),
    ("write_stdin", "Write input to a running shell session and return recent output. Polling a background session is unnecessary; its result is delivered automatically.", "none", False, 600, "single", WriteStdinInput, WriteStdinResultData, "run_shell"),
    ("control_shell", "Resize a PTY, stop a command, close PIPE stdin, or move a running session to the background in this Run. PTY Ctrl-D is terminal input, not a stdin half-close.", "none", False, 600, "single", ControlShellInput, ControlShellResultData, "run_shell"),
)
TOOL_SPECS = tuple(ToolSpec.model_validate({
    "name": name,
    "description": description,
    "sideEffect": side_effect,
    "approvalRequired": approval,
    "timeoutSeconds": timeout,
    "batchPolicy": batch,
    "visibility": "direct",
    "inputSchema": input_model.model_json_schema(by_alias=True),
    "resultSchema": result_model(data_model).model_json_schema(by_alias=True),
    "modelProjectionPolicy": projection,
    "contractVersion": 1,
}) for (
    name, description, side_effect, approval, timeout, batch,
    input_model, data_model, projection,
) in _BUILTIN_CONTRACTS)
if len({spec.name for spec in TOOL_SPECS}) != len(TOOL_SPECS):
    raise RuntimeError("duplicate tool spec")


def _tool_specs(
    *, supports_custom_tools: bool, supports_tool_grammar: bool
) -> tuple[ToolSpec, ...]:
    if not (supports_custom_tools and supports_tool_grammar):
        return TOOL_SPECS
    patch_format = CustomToolFormat(
        type="grammar", syntax="lark", definition=patch_grammar()
    )
    return tuple(
        spec.model_copy(update={
            "description": (
                "This is a FREEFORM tool. Edit files using Codex Patch. "
                "Read the relevant current lines before editing and use exact "
                "surrounding context for updates. "
                "Submit raw Patch text, not JSON or Markdown fences. "
            ),
            "input_kind": "custom",
            "input_schema": None,
            "input_format": patch_format,
        }) if spec.name == "apply_patch" else spec
        for spec in TOOL_SPECS
    )


class _BuiltinAdapter:
    def __init__(
        self,
        executor: ToolExecutor,
        spec: ToolSpec,
        operation: str,
    ) -> None:
        self.executor = executor
        self.spec = spec
        self.operation = operation
        self.workspace = executor.workspace

    def execute(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        return self.executor.execute_read(
            self.spec.name, self.operation, arguments, cancel
        )

    def prepare_file_change(
        self, arguments: object, cancel: threading.Event
    ) -> FileChange | PreparedPatch | dict[str, object]:
        return self.executor._prepare_file_change(
            self.spec.name, self.operation, arguments, cancel
        )

    def commit_file_change(
        self, change: FileChange, cancel: threading.Event
    ) -> dict[str, object]:
        return self.executor.commit_file_change(self.spec.name, change, cancel)

    def commit_patch(
        self, change: PreparedPatch, cancel: threading.Event
    ) -> tuple[dict[str, object], AppliedPatchDelta]:
        return self.executor.commit_patch(self.spec.name, change, cancel)

    def prepare_shell(self, cwd: str, cancel: threading.Event) -> WorkspaceIdentity:
        return self.executor.prepare_shell(cwd, cancel)


def builtin_tool_registry(
    executor: ToolExecutor,
    *,
    supports_custom_tools: bool = False,
    supports_tool_grammar: bool = False,
) -> ToolRegistry:
    operations = (
        "list", "read", "range", "search", "search_wait", "patch", "shell", "shell", "shell"
    )
    specs = _tool_specs(
        supports_custom_tools=supports_custom_tools,
        supports_tool_grammar=supports_tool_grammar,
    )
    entries: list[ToolRegistryEntry] = []
    for spec, operation, contract in zip(
        specs, operations, _BUILTIN_CONTRACTS, strict=True
    ):
        encoded = json.dumps(
            spec.model_dump(mode="json", by_alias=True),
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        provenance = ToolProvenance.model_validate({
            "kind": "builtin",
            "sourceId": "eidos",
            "sourceVersion": "2" if spec.name in {"apply_patch", "run_shell", "write_stdin"} else "1",
            "contentHash": hashlib.sha256(encoded).hexdigest(),
        })
        adapter = _BuiltinAdapter(executor, spec, operation)
        entries.append(ToolRegistryEntry(
            spec,
            provenance,
            adapter,
            None if spec.input_kind == "custom" else contract[6],
            contract[7],
            runtime=ShellToolRuntime(adapter, spec, provenance) if operation == "shell" else None,
        ))
    return ToolRegistry(tuple(entries))


def canonical_tool_result(
    tool_name: str,
    result: dict[str, object],
    *,
    data_model: type[BaseModel] | None = None,
) -> dict[str, object]:
    normalized = {
        "schemaVersion": 1,
        "toolContractVersion": 1,
        "toolName": tool_name,
        "outcome": result.get("outcome", "error"),
        "code": result.get("code", "unknown_error"),
        "summary": result.get("summary", "Tool request failed"),
        "data": result.get("data", {}),
        "sideEffectsMayExist": bool(result.get("sideEffectsMayExist", False)),
        "reconciliationRequired": bool(result.get(
            "reconciliationRequired",
            result.get("sideEffectsMayExist", False)
            if result.get("outcome", "error") != "success"
            else False,
        )),
    }
    if data_model is None:
        data_model = next(
            (
                contract[7]
                for contract in _BUILTIN_CONTRACTS
                if contract[0] == tool_name
            ),
            None,
        )
        if data_model is None and tool_name == "read_tool_output":
            from eidos_runtime.tools.read_tool_output import ReadToolOutputResultData

            data_model = ReadToolOutputResultData
    validated = (
        result_model(data_model).model_validate_json(json.dumps(
            normalized,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
            allow_nan=False,
        ))
        if data_model is not None
        else ToolResultDto.model_validate(normalized)
    ).model_dump(mode="json", by_alias=True, exclude_unset=True)
    encoded = json.dumps(
        validated, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode("utf-8")
    if len(encoded) > max(tool_result_limit(tool_name), MAX_PATCH_RESULT_BYTES):
        return _error(tool_name, "tool_result_too_large", "Tool result exceeded the safe size limit")
    return validated


class ToolExecutor:
    def __init__(
        self,
        workspace: Path | WorkspaceIdentity,
        search_driver: WorkspaceSearchDriver | None = None,
        *,
        supports_custom_tools: bool = False,
        supports_tool_grammar: bool = False,
    ) -> None:
        if isinstance(workspace, WorkspaceIdentity):
            identity = workspace
        else:
            path = workspace.resolve()
            metadata = path.stat()
            identity = WorkspaceIdentity(
                path=path,
                device=metadata.st_dev,
                inode=metadata.st_ino,
                owner=metadata.st_uid,
            )
        try:
            root_fd = local_files.open_directory(identity.path)
        except OSError:
            raise WorkspacePathError("workspace_unavailable") from None
        metadata = os.fstat(root_fd)
        if (
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_uid,
        ) != (identity.device, identity.inode, identity.owner):
            os.close(root_fd)
            raise WorkspacePathError("workspace_identity_changed")

        self._external_writers: dict[str, WorkspaceIdentity] = {}
        self.write_permissions: EffectivePermissionProfile | None = None
        self._revalidate_write_permissions: Callable[[], EffectivePermissionProfile] | None = None
        self.unsandboxed_write = False
        self.full_access = False
        self.dangerous_write = False
        self.external_write_approved = False
        self.workspace = identity
        self.root_fd = root_fd
        self.reader = WorkspaceReader(identity)
        self.workspace_index = WorkspaceIndex(identity)
        self._additional_indexes = {root.path: WorkspaceIndex(root) for root in identity.additional_roots}
        self.search_driver = search_driver or RipgrepSearchDriver()
        self._search_lock = threading.Lock()
        self._search_sessions: dict[str, _SearchSession] = {}
        self._search_closed = False
        self._active_skill_roots: Callable[[], tuple[Path, ...]] = lambda: ()
        self.supports_custom_tools = supports_custom_tools
        self.supports_tool_grammar = supports_tool_grammar
        self.registry = builtin_tool_registry(
            self,
            supports_custom_tools=supports_custom_tools,
            supports_tool_grammar=supports_tool_grammar,
        )

    def _project_writer(self, value: str | Path) -> WorkspaceIdentity | None:
        path = Path(value)
        if not path.is_absolute():
            return None
        for identity in sorted(
            (self.workspace, *self.workspace.additional_roots),
            key=lambda item: len(item.path.parts),
            reverse=True,
        ):
            if path == identity.path or identity.path in path.parents:
                if identity is self.workspace:
                    return None
                if path != identity.path:
                    resolve_workspace_write_path(str(path), identity.path)
                return identity
        return None

    def external_patch_paths(
        self, arguments: object, *, approval_roots: tuple[str, ...] = (),
    ) -> tuple[Path, ...]:
        raw = arguments if isinstance(arguments, str) else ApplyPatchInput.model_validate(arguments).patch
        paths = []
        for hunk in parse_patch(raw):
            for value in (hunk.path, getattr(hunk, "move_to", None)):
                if value is None:
                    continue
                path = self.workspace.path / value
                if ".." in path.parts or path.resolve(strict=False) != path:
                    raise WorkspacePathError("workspace_boundary_violation")
                root = self._project_writer(path)
                authorized_root = root.path if root else self.workspace.path
                if path.is_relative_to(authorized_root):
                    reject_protected_metadata_spelling(path.relative_to(authorized_root).parts)
                else:
                    require_canonical_write_target(path)
                if not path.is_relative_to(authorized_root) or any(
                    part in _PROTECTED_WORKSPACE_METADATA_NAMES
                    for part in path.relative_to(authorized_root).parts
                ) or any(
                    path.is_relative_to(root) for root in approval_roots
                ):
                    paths.append(path)
        return tuple(dict.fromkeys(paths))

    @contextmanager
    def external_write_scope(
        self, paths: tuple[Path, ...], permissions: EffectivePermissionProfile,
        revalidate: Callable[[], EffectivePermissionProfile] | None = None,
    ) -> Iterator[None]:
        # This scope only permits preparation. The approval callback enables commit.
        identities = {}
        for path in paths:
            parent = path.parent
            while not parent.exists():
                parent = parent.parent
            with ToolExecutor(parent) as writer:
                if writer.workspace.path != parent:
                    raise WorkspacePathError("workspace_identity_changed")
                identities[str(path)] = writer.workspace
        self._external_writers = identities
        self.write_permissions = permissions
        self._revalidate_write_permissions = revalidate
        try:
            yield
        finally:
            self._external_writers = {}
            self.write_permissions = None
            self._revalidate_write_permissions = None
            self.external_write_approved = False
            self.unsandboxed_write = False
            self.dangerous_write = False

    def _resolve_write_path(self, value: str) -> str:
        absolute = str(self.workspace.path / value)
        project = self._project_writer(absolute)
        if project is not None:
            with WorkspaceReader(project):
                pass
            if not self._protected_write_allowed(Path(absolute)) and _is_protected_workspace_metadata_path(Path(absolute), project.path):
                raise WorkspacePathError("permission_not_requestable")
            if self.write_permissions is not None and not self.write_permissions.allows_file_write(Path(absolute)):
                raise WorkspacePathError("permission_not_requestable")
            return absolute
        resolved = absolute if absolute in self._external_writers else resolve_workspace_write_path(value, self.workspace.path)
        target = self.workspace.path / resolved
        if not self._protected_write_allowed(target) and _is_protected_workspace_metadata_path(target, self.workspace.path):
            raise WorkspacePathError("permission_not_requestable")
        if self.write_permissions is not None and not self.write_permissions.allows_file_write(target):
            raise WorkspacePathError("permission_not_requestable")
        return resolved

    def _protected_write_allowed(self, target: Path) -> bool:
        return bool(self.write_permissions and (
            self.write_permissions.full_access
            or self.write_permissions.overrides_protection(target, FileSystemAccessMode.WRITE)
        ))

    def verify_write_scope(self) -> None:
        self._verify_root()
        if self._revalidate_write_permissions is not None:
            try:
                current_permissions = self._revalidate_write_permissions()
            except (OSError, ValueError, RuntimeError):
                raise WorkspacePathError("workspace_identity_changed") from None
            if current_permissions != self.write_permissions:
                raise WorkspacePathError("workspace_identity_changed")
        for identity in self._external_writers.values():
            with ToolExecutor(identity) as writer:
                writer._verify_root()
        if self.write_permissions is not None:
            for entry in self.write_permissions.entries:
                if entry.source == "additional" and (
                    str(Path(entry.requested_path).resolve(strict=True)) != entry.resolved_path
                ):
                    raise WorkspacePathError("workspace_identity_changed")

    def __enter__(self) -> ToolExecutor:
        return self

    def __exit__(self, _type, _value, _traceback) -> None:
        self.close()

    def close(self) -> None:
        with self._search_lock:
            self._search_closed = True
            sessions = tuple(self._search_sessions.values())
            self._search_sessions.clear()
        for session in sessions:
            session.cancel.set()
            if session.thread is None:
                session.done.set()
        for session in sessions:
            if session.thread is not None:
                session.thread.join(timeout=2)
        self.reader.close()
        if self.root_fd >= 0:
            os.close(self.root_fd)
            self.root_fd = -1

    def set_active_skill_roots(
        self, roots: Callable[[], tuple[Path, ...]]
    ) -> None:
        self._active_skill_roots = roots

    def has_search_session(self, session_id: str) -> bool:
        with self._search_lock:
            return session_id in self._search_sessions

    def execute(
        self,
        tool_name: str,
        arguments: dict[str, object],
        cancel: threading.Event,
    ) -> dict[str, object]:
        entry = self.registry.get(tool_name)
        validation = entry.validate_arguments(arguments) if entry else None
        if (
            entry is None
            or validation is None
            or not validation.valid
            or validation.normalized_arguments is None
        ):
            return _error(tool_name, "invalid_arguments", "Invalid arguments")
        return entry.adapter.execute(validation.normalized_arguments, cancel)

    def prepare_file_change(
        self,
        tool_name: str,
        arguments: object,
        cancel: threading.Event,
    ) -> FileChange | PreparedPatch | dict[str, object]:
        entry = self.registry.get(tool_name)
        if entry is None and tool_name in {"write_file", "delete_file"}:
            operation = "write" if tool_name == "write_file" else "delete"
            return self._prepare_file_change(tool_name, operation, arguments, cancel)
        prepare = getattr(entry.adapter, "prepare_file_change", None) if entry else None
        if entry is None:
            return _error(tool_name, "invalid_arguments", "Invalid arguments")
        if entry.spec.input_kind == "custom":
            validation = entry.validate_custom_input(arguments)
            normalized = validation.normalized_input
        else:
            validation = entry.validate_arguments(
                arguments,
                enforce_size=entry.spec.name != "apply_patch",
            )
            normalized = validation.normalized_arguments
        if (
            validation is None
            or not validation.valid
            or normalized is None
            or prepare is None
        ):
            code = (
                validation.reason_code
                if validation and validation.reason_code == "patch_too_large"
                else "invalid_arguments"
            )
            summary = (
                f"Patch exceeds the {MAX_PATCH_BYTES}-byte input budget"
                if code == "patch_too_large"
                else "Invalid arguments"
            )
            return _error(tool_name, code, summary)
        return prepare(normalized, cancel)

    def shell_cwd(self, value: str) -> WorkspaceIdentity:
        self._verify_root()
        absolute_cwd = self.workspace.path / value
        project = self._project_writer(absolute_cwd)
        if project is not None:
            with ToolExecutor(project) as selected:
                return selected.shell_cwd(str(absolute_cwd))
        if self.full_access and Path(value).is_absolute():
            resolve_read_path(value, self.workspace.path, (Path("/"),))
            with ToolExecutor(Path(value)) as external:
                return external.workspace
        relative = (
            "."
            if value == "." or Path(value) == self.workspace.path
            else resolve_workspace_write_path(value, self.workspace.path)
        )
        if relative == ".":
            return self.workspace
        parts = _validate_relative_path(relative)
        descriptor = os.dup(self.root_fd)
        try:
            for part in parts:
                next_fd = self._open_directory(descriptor, part)
                os.close(descriptor)
                descriptor = next_fd
            path = Path(_fd_path(descriptor))
            if self.workspace.path not in path.parents and path != self.workspace.path:
                raise WorkspacePathError("workspace_boundary_violation")
            metadata = os.fstat(descriptor)
            return WorkspaceIdentity(
                path=path,
                device=metadata.st_dev,
                inode=metadata.st_ino,
                owner=metadata.st_uid,
                git_dir=self.workspace.git_dir,
                git_common_dir=self.workspace.git_common_dir,
                git_dir_identity=self.workspace.git_dir_identity,
                git_common_identity=self.workspace.git_common_identity,
            )
        finally:
            os.close(descriptor)

    def prepare_shell(
        self, value: str, cancel: threading.Event
    ) -> WorkspaceIdentity:
        """Validate only the process launch boundary.

        Workspace-wide indexing is reconciliation work, not a prerequisite for
        starting a bounded shell process. The caller still re-checks the root
        identity and cwd after approval, while ``refresh_workspace_index`` is
        kept for post-execution mutation and safety reconciliation.
        """
        self._verify_root()
        for root in self.workspace.additional_roots:
            with WorkspaceReader(root):
                pass
        cwd = self.shell_cwd(value)
        self._verify_root()
        return cwd

    def refresh_workspace_index(
        self, cancel: threading.Event
    ):
        self._verify_root()
        deadline = time.monotonic() + SHELL_PREFLIGHT_DEADLINE_SECONDS
        self._verify_shell_workspace(cancel, deadline=deadline)
        for root in self.workspace.additional_roots:
            with ToolExecutor(root, self.search_driver) as executor:
                executor.workspace_index = self._additional_indexes[root.path]
                executor._verify_shell_workspace(cancel, deadline=deadline)
        return self.workspace_manifest()

    def workspace_manifest(self):
        from dataclasses import replace
        from eidos_runtime.sandbox.workspace_manifest import WorkspaceManifest
        manifests = [(None, self.workspace_index.manifest()), *(
            (root, index.manifest()) for root, index in self._additional_indexes.items()
        )]
        entries = []
        seen_paths: set[str] = set()
        for root, manifest in manifests:
            for entry in manifest.entries:
                absolute_path = str(
                    (self.workspace.path if root is None else root) / entry.path
                )
                if absolute_path in seen_paths:
                    continue
                seen_paths.add(absolute_path)
                entries.append(
                    entry
                    if root is None
                    else replace(entry, path=absolute_path)
                )
        return WorkspaceManifest(
            tuple(entries),
            all(manifest.complete for _, manifest in manifests),
            any(manifest.truncated for _, manifest in manifests),
        )

    def execute_read(
        self,
        tool_name: str,
        operation: str,
        arguments: dict[str, object],
        cancel: threading.Event,
    ) -> dict[str, object]:
        tool = {
            "list": self._list_files,
            "read": self._read_file,
            "range": self._read_file_range,
            "search": self._search_text,
            "search_wait": self._search_text_wait,
        }.get(operation)
        if tool is None:
            return _error(tool_name, "tool_not_found", "Tool is not available")
        try:
            self._verify_root()
            _check_cancel(cancel)
            result = tool(arguments, cancel)
            return canonical_tool_result(tool_name, result)
        except ToolCancelled:
            return _error(tool_name, "canceled", "Tool was canceled")
        except DiscoveryScopeError as error:
            return _error(tool_name, error.code, "Workspace discovery ignore file is unavailable")
        except SearchDriverError as error:
            code = "canceled" if error.code == "search_backend_canceled" else error.code
            return _error(tool_name, code, "Workspace search backend is unavailable")
        except WorkspacePathError as error:
            summary = (
                "Path is outside the authorized workspace or active Skill roots."
                if error.code == "path_outside_authorized_roots"
                else "Workspace path is unavailable"
            )
            return _error(tool_name, error.code, summary)

    def _prepare_file_change(
        self,
        tool_name: str,
        operation: str,
        arguments: object,
        cancel: threading.Event,
    ) -> FileChange | PreparedPatch | dict[str, object]:
        if operation not in {"write", "patch", "delete"}:
            return _error(tool_name, "tool_not_found", "Tool is not available")
        if operation == "patch":
            return self._prepare_codex_patch(tool_name, arguments, cancel)
        try:
            self._verify_root()
            _check_cancel(cancel)
            scanned_arguments = default_scanner().scan_json(arguments)
            if scanned_arguments != arguments:
                raise SensitiveScanError("sensitive tool arguments")
            path_value = arguments["path"]
            assert isinstance(path_value, str)
            parts = _validate_relative_path(path_value)
            normalized_path = "/".join(parts)
            if not self._protected_write_allowed(self.workspace.path / normalized_path) and _is_protected_workspace_metadata_path(
                self.workspace.path / normalized_path, self.workspace.path
            ):
                raise WorkspacePathError("permission_not_requestable")
            existing = self._read_existing_for_change(normalized_path, cancel)
            deleting = operation == "delete"
            if deleting:
                if existing is None:
                    raise WorkspacePathError("file_unavailable")
                candidate = b""
            else:
                content = arguments["content"]
                assert isinstance(content, str)
                candidate = content.encode("utf-8")
            if len(candidate) > MAX_FILE_CHANGE_BYTES:
                raise WorkspacePathError("file_too_large")
            base_content = existing[0] if existing is not None else b""
            base_text = base_content.decode("utf-8", errors="strict")
            candidate_text = candidate.decode("utf-8", errors="strict")
            if _has_unsupported_text_control(base_text) or _has_unsupported_text_control(
                candidate_text
            ):
                raise WorkspacePathError("unsupported_text_content")
            base_sha256 = (
                hashlib.sha256(base_content).hexdigest()
                if existing is not None
                else None
            )
            mode = existing[1] if existing is not None else 0o644
            diff = _build_change_diff(
                base_text,
                candidate_text,
                (
                    f"a/{normalized_path}" if existing is not None else "/dev/null"
                ),
                "/dev/null" if deleting else f"b/{normalized_path}",
            )
            if existing is None and not diff:
                diff = f"--- /dev/null\n+++ b/{normalized_path}\n"
            if len(diff.encode("utf-8")) > MAX_DIFF_BYTES:
                raise WorkspacePathError("diff_too_large")
            return FileChange(
                path=normalized_path,
                content=candidate,
                base_sha256=base_sha256,
                mode=mode,
                diff=diff,
                delete=deleting,
            )
        except SensitiveScanError:
            return _error(tool_name, "sensitive_content_rejected", "Sensitive arguments were rejected")
        except UnicodeDecodeError:
            return _error(tool_name, "invalid_utf8", "File is not valid UTF-8")
        except ToolCancelled:
            return _error(tool_name, "canceled", "Tool was canceled")
        except WorkspacePathError as error:
            return _error(tool_name, error.code, "File change could not be prepared")

    def _prepare_codex_patch(
        self,
        tool_name: str,
        arguments: object,
        cancel: threading.Event,
    ) -> PreparedPatch | dict[str, object]:
        """Prepare either transport's Patch through the same parser and write boundary."""
        try:
            self._verify_root()
            _check_cancel(cancel)
            if isinstance(arguments, str):
                patch_value = arguments
            else:
                try:
                    request = ApplyPatchInput.model_validate(arguments)
                except ValidationError:
                    return _error(
                        tool_name,
                        "TOOL_ARGUMENT_CONTRACT_VIOLATION",
                        "Expected a single JSON field `patch` containing Codex Patch text",
                    )
                patch_value = request.patch
            try:
                patch_bytes = len(patch_value.encode("utf-8"))
            except UnicodeEncodeError:
                raise CodexPatchError("invalid_utf8", "Patch must be valid UTF-8") from None
            if patch_bytes > MAX_PATCH_BYTES:
                raise CodexPatchError("patch_too_large", f"Patch exceeds the {MAX_PATCH_BYTES}-byte input budget")
            hunks = parse_patch(patch_value)
            if not hunks:
                return _error(
                    tool_name,
                    "patch_format_error",
                    "Patch format error: patch contains no file hunks",
                )
            planned: dict[str, tuple[bytes, int] | None] = {}
            prepared: list[FileChange] = []
            diffs: list[str] = []
            working_bytes = 0
            current_path: str | None = None
            for hunk in hunks:
                _check_cancel(cancel)
                if isinstance(hunk, AddFile):
                    kind = "add"
                elif isinstance(hunk, DeleteFile):
                    kind = "delete"
                elif isinstance(hunk, UpdateFile):
                    kind = "update"
                else:
                    raise CodexPatchError(
                        "patch_format_error", "Patch format error: unknown file hunk"
                    )
                path_value = hunk.path
                current_path = path_value
                path = self._resolve_write_path(path_value)
                current_path = path
                existing = planned.get(path, _MISSING)
                if existing is _MISSING:
                    existing = self._read_existing_for_change(
                        path, cancel, allow_missing_parents=True
                    )
                    planned[path] = existing
                working_bytes += 4096 + (len(existing[0]) if existing is not None else 0)
                if working_bytes > MAX_PATCH_WORKING_BYTES:
                    raise WorkspacePathError("patch_working_set_too_large")
                if kind == "add":
                    content_value = hunk.content
                    candidate = content_value.encode("utf-8")
                    _validate_patch_content(candidate)
                    if len(candidate) > MAX_FILE_CHANGE_BYTES:
                        raise WorkspacePathError("file_too_large")
                    working_bytes += len(candidate)
                    if working_bytes > MAX_PATCH_WORKING_BYTES:
                        raise WorkspacePathError("patch_working_set_too_large")
                    old_content = None if existing is None else existing[0]
                    mode = 0o644 if existing is None else existing[1]
                    change = _make_patch_change(
                        path=path,
                        candidate=candidate,
                        existing=existing,
                        mode=mode,
                        kind="add",
                        create_missing_parent=True,
                    )
                    planned[path] = (candidate, mode)
                    prepared.append(change)
                    diffs.append(_patch_diff(path, old_content, candidate))
                    continue
                if kind == "delete":
                    if existing is None:
                        raise WorkspacePathError("file_unavailable")
                    _validate_patch_content(existing[0])
                    change = _make_patch_change(
                        path=path,
                        candidate=b"",
                        existing=existing,
                        mode=existing[1],
                        kind="delete",
                        delete=True,
                    )
                    planned[path] = None
                    prepared.append(change)
                    diffs.append(_patch_diff(path, existing[0], b"", delete=True))
                    continue
                if kind != "update":
                    raise CodexPatchError(
                        "patch_format_error",
                        f"Patch format error in hunk for {path}: unknown hunk kind '{kind}'",
                    )
                if existing is None:
                    raise WorkspacePathError("file_unavailable")
                has_utf8_bom = existing[0].startswith(b"\xef\xbb\xbf")
                original_bytes = existing[0][3:] if has_utf8_bom else existing[0]
                original_text = original_bytes.decode("utf-8", errors="strict")
                candidate_text = apply_update(original_text, hunk)
                candidate = (b"\xef\xbb\xbf" if has_utf8_bom else b"") + candidate_text.encode("utf-8")
                _validate_patch_content(candidate)
                if len(candidate) > MAX_FILE_CHANGE_BYTES:
                    raise WorkspacePathError("file_too_large")
                working_bytes += len(candidate)
                if working_bytes > MAX_PATCH_WORKING_BYTES:
                    raise WorkspacePathError("patch_working_set_too_large")
                move_value = hunk.move_to
                if move_value is not None:
                    if not isinstance(move_value, str):
                        raise CodexPatchError(
                            "patch_format_error",
                            f"Patch format error in Update File hunk for {path}: move destination is invalid",
                        )
                    current_path = move_value
                    destination = self._resolve_write_path(move_value)
                    current_path = destination
                    destination_existing = planned.get(destination, _MISSING)
                    if destination_existing is _MISSING:
                        destination_existing = self._read_existing_for_change(
                            destination, cancel, allow_missing_parents=True
                        )
                        planned[destination] = destination_existing
                    working_bytes += len(destination_existing[0]) if destination_existing is not None else 0
                    if working_bytes > MAX_PATCH_WORKING_BYTES:
                        raise WorkspacePathError("patch_working_set_too_large")
                    change = _make_patch_change(
                        path=path,
                        candidate=candidate,
                        existing=existing,
                        mode=existing[1],
                        kind="move",
                        old_path=path,
                        new_path=destination,
                        create_missing_parent=True,
                        destination=destination_existing,
                        destination_mode=(
                            existing[1]
                            if destination_existing is None
                            else destination_existing[1]
                        ),
                    )
                    planned[path] = None
                    planned[destination] = (candidate, existing[1])
                    prepared.append(change)
                    diffs.append(_patch_diff(path, existing[0], candidate, destination))
                else:
                    change = _make_patch_change(
                        path=path,
                        candidate=candidate,
                        existing=existing,
                        mode=existing[1],
                        kind="update",
                    )
                    planned[path] = (candidate, existing[1])
                    prepared.append(change)
                    diffs.append(_patch_diff(path, existing[0], candidate))
            current_path = None
            diff = "".join(diffs)
            if len(diff.encode("utf-8")) > MAX_DIFF_BYTES:
                raise WorkspacePathError("diff_too_large")
            return PreparedPatch(tuple(prepared), diff)
        except UnicodeDecodeError:
            target_hint = f" ({current_path})" if locals().get("current_path") else ""
            return _error(tool_name, "invalid_utf8", f"File is not valid UTF-8{target_hint}")
        except ToolCancelled:
            return _error(tool_name, "canceled", "Tool was canceled")
        except CodexPatchError as error:
            return _error(tool_name, error.code, format_patch_error(error))
        except WorkspacePathError as error:
            return _error(
                tool_name,
                error.code,
                _format_prepare_path_error(error.code, locals().get("current_path")),
            )

    def commit_file_change(
        self,
        tool_name: str,
        change: FileChange,
        cancel: threading.Event,
    ) -> dict[str, object]:
        project = self._project_writer(change.path)
        external = self._external_writers.get(change.path) or project
        if external is not None:
            if project is None and not self.external_write_approved:
                return _error(tool_name, "approval_required", "External file write requires approval")
            try:
                self.verify_write_scope()
            except (WorkspacePathError, OSError, ValueError):
                return _error(tool_name, "workspace_identity_changed", "Approved paths or permissions changed")
            local = replace(change, path=Path(change.path).relative_to(external.path).as_posix())
            try:
                with ToolExecutor(external) as writer:
                    writer.write_permissions = self.write_permissions
                    writer.unsandboxed_write = self.unsandboxed_write
                    result = writer.commit_file_change(tool_name, local, cancel)
            except WorkspacePathError as error:
                return _error(tool_name, error.code, "Approved file directory changed")
            data = result.get("data")
            if isinstance(data, dict) and "path" in data:
                data["path"] = change.path
            return result
        temporary_name: str | None = None
        preserve_temporary = False
        parent_fd = -1
        source_fd = -1
        try:
            self.verify_write_scope()
            _check_cancel(cancel)
            parts = _validate_relative_path(change.path)
            if not self._protected_write_allowed(self.workspace.path / change.path) and _is_protected_workspace_metadata_path(
                self.workspace.path / change.path, self.workspace.path
            ):
                raise WorkspacePathError("permission_not_requestable")
            if self.write_permissions is not None and not self.write_permissions.allows_file_write(self.workspace.path / change.path):
                raise WorkspacePathError("permission_not_requestable")
            parent_fd = self._open_parent(
                parts, create_missing=change.create_missing_parent and change.base_sha256 is None
            )
            source_fd = self._open_verified_base(
                parent_fd, parts[-1], change.base_sha256, cancel
            )
            if change.delete:
                if local_files.WINDOWS and source_fd >= 0:
                    os.close(source_fd)
                    source_fd = -1
                final_move_started = True
                status = secure_workspace_move(
                    self.workspace.path, self.workspace.path / change.path,
                    self.workspace.path / change.path, change.base_sha256,
                    effective_permissions=self.write_permissions,
                    unsandboxed=self.unsandboxed_write, delete=True,
                    root_fd=self.root_fd, cancel=cancel,
                )
                if status == "committed":
                    return _success(tool_name, "File deleted", {"path": change.path})
                return _commit_error(
                    tool_name,
                    "file_commit_uncertain" if status == "uncertain" else
                    "file_version_conflict" if status == "conflict" else
                    "sandbox_unavailable" if status == "unavailable" else "file_write_failed",
                    "File deletion could not be confirmed" if status == "uncertain" else "File was not deleted",
                    side_effects=status == "uncertain",
                )
            if change.base_sha256 is None:
                temporary_name = f".eidos-{uuid.uuid4().hex}.tmp"
                flags = os.O_RDWR | os.O_CREAT | os.O_EXCL
                descriptor = local_files.open_file(
                    temporary_name, flags, change.mode, dir_fd=self.root_fd,
                )
                try:
                    offset = 0
                    while offset < len(change.content):
                        _check_cancel(cancel)
                        written = os.write(descriptor, change.content[offset:])
                        if written <= 0:
                            raise WorkspacePathError("file_write_failed")
                        offset += written
                    local_files.set_file_mode(descriptor, change.mode)
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
            if source_fd >= 0:
                os.close(source_fd)
                source_fd = -1
            _check_cancel(cancel)
            self._verify_base_version(parent_fd, parts[-1], change.base_sha256, cancel)
            workspace_path = Path(_fd_path(self.root_fd))
            if workspace_path != self.workspace.path:
                raise WorkspacePathError("workspace_identity_changed")
            source_path = workspace_path / temporary_name if temporary_name else workspace_path.joinpath(*parts)
            target_path = workspace_path.joinpath(*parts)
            final_move_started = True
            move_status = secure_workspace_move(
                workspace_path,
                source_path,
                target_path,
                change.base_sha256,
                effective_permissions=self.write_permissions,
                unsandboxed=self.unsandboxed_write,
                candidate_sha256=hashlib.sha256(change.content).hexdigest(),
                content=change.content if change.base_sha256 is not None else None,
                root_fd=self.root_fd,
                cancel=cancel,
            )
            if move_status == "uncertain":
                preserve_temporary = True
                return _commit_error(
                    tool_name,
                    "file_commit_uncertain",
                    "File change outcome could not be verified",
                    side_effects=True,
                    path=change.path,
                )
            if move_status in {"conflict", "failed", "unavailable"}:
                return _commit_error(
                    tool_name,
                    (
                        "file_version_conflict"
                        if move_status == "conflict"
                        else "sandbox_unavailable" if move_status == "unavailable"
                        else "file_write_failed"
                    ),
                    "Secure file commit did not change the target",
                    side_effects=False,
                )
            current_parent_fd = self._open_parent(
                parts, create_missing=False
            )
            os.close(parent_fd)
            parent_fd = current_parent_fd
            committed_fd = self._open_file_at(parent_fd, parts[-1])
            try:
                committed, _metadata = _read_regular_file(
                    committed_fd, threading.Event(), limit=MAX_EDIT_FILE_BYTES
                )
            finally:
                os.close(committed_fd)
            if committed != change.content:
                return _commit_error(
                    tool_name, "file_write_verification_failed",
                    "File change outcome is uncertain", side_effects=True,
                    path=change.path,
                )
            if change.base_sha256 is None:
                temporary_name = None
                try:
                    local_files.sync_directory(parent_fd)
                    local_files.sync_directory(self.root_fd)
                except OSError:
                    return _commit_error(
                        tool_name,
                        "file_commit_uncertain",
                        "File changed but durability could not be confirmed",
                        side_effects=True,
                        path=change.path,
                        sha256=hashlib.sha256(committed).hexdigest(),
                    )
            return _success(
                tool_name,
                "File change committed",
                {
                    "path": change.path,
                    "sha256": hashlib.sha256(committed).hexdigest(),
                    "sizeBytes": len(committed),
                },
            )
        except ToolCancelled:
            return _error(tool_name, "canceled", "Tool was canceled")
        except WorkspacePathError as error:
            if locals().get("move_status") == "conflict":
                return _commit_error(
                    tool_name,
                    "file_version_conflict",
                    "File changed before commit; the target was not written",
                    side_effects=False,
                )
            if locals().get("final_move_started", False):
                return _commit_error(
                    tool_name,
                    "file_commit_uncertain",
                    "File change outcome could not be verified",
                    side_effects=True,
                )
            return _error(tool_name, error.code, "File change was not committed")
        except OSError:
            if locals().get("move_status") == "conflict":
                return _commit_error(
                    tool_name,
                    "file_version_conflict",
                    "File changed before commit; the target was not written",
                    side_effects=False,
                )
            if locals().get("final_move_started", False):
                return _commit_error(
                    tool_name,
                    "file_commit_uncertain",
                    "File change outcome could not be verified",
                    side_effects=True,
                )
            return _error(tool_name, "file_write_failed", "File change was not committed")
        finally:
            if source_fd >= 0:
                os.close(source_fd)
            if temporary_name is not None and not preserve_temporary:
                try:
                    local_files.unlink_at(temporary_name, self.root_fd)
                except OSError:
                    pass
            if parent_fd >= 0:
                os.close(parent_fd)

    def commit_patch(
        self,
        tool_name: str,
        prepared: PreparedPatch,
        cancel: threading.Event,
    ) -> tuple[dict[str, object], AppliedPatchDelta]:
        """Commit patch changes in order through the existing file primitive."""
        delta = AppliedPatchDelta()
        for change in prepared.changes:
            if cancel.is_set():
                return _patch_failure_with_delta(
                    _error(tool_name, "canceled", "Patch stopped before the next file"), delta,
                ), delta
            if change.kind != "move":
                result = self.commit_file_change(tool_name, change, cancel)
                if _file_change_committed(result):
                    delta = delta.append(_delta_for_file_change(change))
                if result.get("outcome") != "success":
                    return _patch_failure_with_delta(result, delta), delta
                continue

            destination = change.new_path
            source = change.old_path or change.path
            if destination is None:
                return _patch_failure_with_delta(
                    _error(
                        tool_name,
                        "patch_format_error",
                        f"Patch format error in move hunk for {source}: destination is missing",
                    ),
                    delta,
                ), delta
            destination_change = FileChange(
                path=destination,
                content=change.content,
                base_sha256=change.destination_base_sha256,
                mode=change.destination_mode,
                diff=change.diff,
                kind="add" if change.destination_base_sha256 is None else "update",
                old_content=change.destination_old_content,
                create_missing_parent=True,
            )
            destination_result = self.commit_file_change(
                tool_name, destination_change, cancel
            )
            if destination_result.get("outcome") != "success":
                return _patch_failure_with_delta(destination_result, delta), delta
            source_change = FileChange(
                path=source,
                content=b"",
                base_sha256=change.base_sha256,
                mode=change.mode,
                diff=change.diff,
                delete=True,
                kind="delete",
                old_content=change.old_content,
            )
            source_result = self.commit_file_change(tool_name, source_change, cancel)
            if source_result.get("outcome") != "success":
                # The destination is already a real committed change. Keep it
                # visible as an add/update because the move is incomplete.
                delta = delta.append(_delta_for_file_change(destination_change))
                return _patch_failure_with_delta(source_result, delta), delta
            delta = delta.append(
                AppliedPatchChange(
                    path=source,
                    kind="move",
                    old_path=source,
                    new_path=destination,
                    old_content=_decode_patch_bytes(change.old_content),
                    new_content=_decode_patch_bytes(change.content),
                )
            )

        if not delta.changes:
            return _success(
                tool_name,
                "Patch did not change any files",
                {"path": prepared.path, "changes": []},
            ), delta
        summary = (
            "Success. Updated the following files: " + ", ".join(
                _delta_summary(change) for change in delta.changes
            )
            if len(delta.changes) <= 20
            else f"Success. Updated {len(delta.changes)} files."
        )
        data: dict[str, object] = {"path": prepared.path, "changes": delta.as_dicts()}
        syntax = _new_syntax_errors(delta)
        if syntax:
            data["possibleSyntaxErrors"] = syntax
        return _success(tool_name, summary, data), delta

    def _list_files(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        path_value = arguments["path"]
        max_depth = arguments["maxDepth"]
        max_entries = arguments["maxEntries"]
        assert isinstance(path_value, str)
        assert isinstance(max_depth, int) and not isinstance(max_depth, bool)
        assert isinstance(max_entries, int) and not isinstance(max_entries, bool)
        resolved = self._resolve_read_path(path_value)
        with self._authorized_reader(resolved) as reader:
            path_value = resolved.relative_path
            scope = WorkspaceDiscoveryScope.load(reader.root_fd)
            deadline = time.monotonic() + TOOL_DEADLINE_SECONDS
            base = "" if path_value == "." else path_value.rstrip("/")
            base_depth = len(Path(base).parts) if base else 0
            discovered, truncated = RipgrepFileEnumerator().enumerate(
                resolved.root,
                deadline=deadline,
                max_entries=max_entries + 1,
                cancel=cancel,
                path=path_value,
            )
            reader._verify_root()
            entries: set[str] = set()
            ignored_directories: dict[str, bool] = {}

            def directory_is_ignored(directory: str) -> bool:
                cached = ignored_directories.get(directory)
                if cached is None:
                    cached = scope.is_ignored(directory, is_directory=True)
                    ignored_directories[directory] = cached
                return cached

            with local_files.directory_stat_walker(reader.root_fd) as stat_walker:
                for relative in discovered:
                    _check_budget(cancel, deadline)
                    parts = Path(relative).parts
                    if not parts or any(part in {"", ".", ".."} for part in parts):
                        continue
                    relative_depth = len(parts) - base_depth
                    if relative_depth < 1 or scope.is_ignored(relative, is_directory=False):
                        continue
                    directories = [
                        directory + "/"
                        for depth in range(1, min(relative_depth - 1, max_depth) + 1)
                        if not directory_is_ignored(
                            directory := "/".join(parts[: base_depth + depth])
                        )
                    ]
                    if relative_depth > max_depth and all(
                        directory in entries for directory in directories
                    ):
                        continue
                    try:
                        metadata = stat_walker.lstat(parts)
                    except OSError:
                        continue
                    if local_files.is_link(metadata) or not stat.S_ISREG(metadata.st_mode):
                        continue
                    entries.update(directories)
                    if relative_depth <= max_depth:
                        entries.add(relative)
                    if len(entries) >= max_entries:
                        truncated = True
                        break
            paths = sorted(entries, key=os.fsencode)[:max_entries]
            return _success(
                "list_files",
                "Listed files",
                {
                    "paths": [_project_read_path(resolved, path) for path in paths],
                    "truncated": truncated,
                },
            )

    def _read_file(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        path_value = arguments["path"]
        assert isinstance(path_value, str)
        resolved = self._resolve_read_path(path_value)
        with self._authorized_reader(resolved) as reader:
            content_bytes, metadata, normalized_path, _truncated = reader.read_file_bytes(
                resolved.relative_path, cancel=cancel, limit=MAX_READ_FILE_BYTES
            )
        try:
            content = content_bytes.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            return _error("read_file", "invalid_utf8", "File is not valid UTF-8")
        if "\x00" in content:
            return _error("read_file", "binary_file", "Binary file content is unavailable")
        if content.startswith("\ufeff"):
            content = content[1:]
        truncated = len(content_bytes) > MAX_FILE_BYTES
        if truncated:
            head = content_bytes[:128 * 1024].decode("utf-8", errors="ignore")
            tail = content_bytes[-128 * 1024:].decode("utf-8", errors="ignore")
            content = head + "\n[...truncated...]\n" + tail
        return _success(
            "read_file",
            "Read file",
            {
                "path": _project_read_path(resolved, normalized_path),
                "content": content,
                "sizeBytes": metadata.st_size,
                "sha256": hashlib.sha256(content_bytes).hexdigest(),
                "truncated": truncated,
                "truncationReason": "head_tail" if truncated else None,
            },
        )

    def _read_file_range(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        path_value = arguments["path"]
        start = arguments["startLine"]
        end = arguments["endLine"]
        assert isinstance(path_value, str) and isinstance(start, int) and isinstance(end, int)
        resolved = self._resolve_read_path(path_value)
        content_bytes, metadata, normalized_path = self._read_stable_path(
            resolved, cancel, MAX_READ_FILE_BYTES
        )
        try:
            content = content_bytes.decode("utf-8-sig", errors="strict")
        except UnicodeDecodeError:
            return _error("read_file_range", "invalid_utf8", "File is not valid UTF-8")
        if "\x00" in content:
            return _error(
                "read_file_range", "binary_file", "Binary file content is unavailable"
            )
        lines = content.splitlines(keepends=True)
        selected: list[str] = []
        size = 0
        next_line: int | None = None
        for number in range(start, min(end, len(lines)) + 1):
            encoded = lines[number - 1].encode("utf-8")
            if size + len(encoded) > MAX_FILE_BYTES:
                next_line = number
                break
            selected.append(lines[number - 1])
            size += len(encoded)
        if next_line is None and end < len(lines):
            next_line = end + 1
        return _success("read_file_range", "Read file range", {
            "path": _project_read_path(resolved, normalized_path), "startLine": start,
            "endLine": start + len(selected) - 1 if selected else start - 1,
            "content": "".join(selected), "nextLine": next_line,
            "sizeBytes": metadata.st_size,
            "sha256": hashlib.sha256(content_bytes).hexdigest(),
        })

    def _read_stable_path(
        self, resolved: ResolvedAuthorizedPath, cancel: threading.Event, limit: int
    ) -> tuple[bytes, os.stat_result, str]:
        last_error: WorkspacePathError | None = None
        with self._authorized_reader(resolved) as reader:
            for _attempt in range(2):
                descriptor, normalized_path = self._open_file(
                    resolved.relative_path, root_fd=reader.root_fd
                )
                try:
                    return (*_read_regular_file(descriptor, cancel, limit=limit), normalized_path)
                except WorkspacePathError as error:
                    last_error = error
                    if error.code != "workspace_changed":
                        raise
                finally:
                    os.close(descriptor)
        assert last_error is not None
        raise last_error

    def _search_text(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        query = arguments["query"]
        path = arguments["path"]
        regex = arguments["regex"]
        include_globs = arguments["includeGlobs"]
        max_results = arguments["maxResults"]
        yield_time_ms = arguments.get("yieldTimeMs", 10_000)
        assert isinstance(query, str)
        assert isinstance(path, str)
        assert isinstance(regex, bool)
        assert isinstance(include_globs, (list, tuple))
        assert isinstance(max_results, int) and not isinstance(max_results, bool)
        assert isinstance(yield_time_ms, int) and not isinstance(yield_time_ms, bool)
        assert isinstance(path, str)
        resolved = self._resolve_read_path(path)
        with self._search_lock:
            completed = tuple(
                session_id
                for session_id, existing in self._search_sessions.items()
                if existing.done.is_set()
            )
            while (
                len(self._search_sessions) >= MAX_RETAINED_SEARCHES
                and completed
            ):
                self._search_sessions.pop(completed[0], None)
                completed = completed[1:]
            if self._search_closed:
                raise ToolCancelled
            if len(self._search_sessions) >= MAX_RETAINED_SEARCHES:
                return _error(
                    "search_text", "search_session_limit", "The bounded search queue is full"
                )
            session = _SearchSession(
                session_id=str(uuid.uuid4()),
                resolved=resolved,
                cancel=threading.Event(),
                done=threading.Event(),
                request=(query, regex, tuple(include_globs), max_results),
            )
            self._search_sessions[session.session_id] = session
            self._start_queued_searches()
        return self._wait_for_search("search_text", session, yield_time_ms, cancel)

    def _search_text_wait(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        session_id = arguments["sessionId"]
        yield_time_ms = arguments["yieldTimeMs"]
        assert isinstance(session_id, str)
        assert isinstance(yield_time_ms, int) and not isinstance(yield_time_ms, bool)
        with self._search_lock:
            session = self._search_sessions.get(session_id)
        if session is None:
            return _error(
                "search_text_wait", "search_session_unavailable", "Search session is unavailable"
            )
        return self._wait_for_search("search_text_wait", session, yield_time_ms, cancel)

    def _start_queued_searches(self) -> None:
        # Called under the owner's lock. Queued requests own no extra thread,
        # process or open reader; only this executor can admit them.
        if self._search_closed:
            return
        active = sum(session.thread is not None and not session.done.is_set() for session in self._search_sessions.values())
        for session in self._search_sessions.values():
            if session.thread is not None or session.done.is_set():
                continue
            if session.cancel.is_set():
                session.done.set()
                continue
            if active >= MAX_ACTIVE_SEARCHES:
                break
            assert session.request is not None
            session.thread = threading.Thread(
                target=self._run_search, args=(session, *session.request),
                name=f'eidos-search-{session.session_id[:8]}', daemon=True,
            )
            active += 1
            session.thread.start()

    def _run_search(
        self,
        session: _SearchSession,
        query: str,
        regex: bool,
        include_globs: tuple[str, ...],
        max_results: int,
    ) -> None:
        try:
            with self._authorized_reader(session.resolved) as reader:
                scope = WorkspaceDiscoveryScope.load(reader.root_fd)
                session.result = self.search_driver.search(
                    WorkspaceSearchRequest(
                        query=query,
                        workspace_path=session.resolved.root,
                        deadline=time.monotonic() + SEARCH_LIFETIME_SECONDS,
                        max_results=max_results,
                        max_preview_characters=MAX_RG_PREVIEW_CHARACTERS,
                        discovery_scope=scope,
                        path=session.resolved.relative_path,
                        regex=regex,
                        include_globs=include_globs,
                    ),
                    session.cancel,
                )
                reader._verify_root()
                if session.resolved.authority == "workspace":
                    self._verify_root()
        except (SearchDriverError, DiscoveryScopeError, WorkspacePathError) as error:
            session.error = error
        finally:
            with self._search_lock:
                session.done.set()
                self._start_queued_searches()

    def _wait_for_search(
        self,
        tool_name: str,
        session: _SearchSession,
        yield_time_ms: int,
        cancel: threading.Event,
    ) -> dict[str, object]:
        deadline = time.monotonic() + yield_time_ms / 1000
        while not session.done.is_set() and not cancel.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            session.done.wait(min(0.1, remaining))
        if cancel.is_set():
            session.cancel.set()
            with self._search_lock:
                if session.thread is None:
                    session.done.set()
            session.done.wait(2)
            if session.done.is_set():
                with self._search_lock:
                    self._search_sessions.pop(session.session_id, None)
            raise ToolCancelled
        if not session.done.is_set():
            return {
                **_success(
                    tool_name,
                    "Search is queued" if session.thread is None else "Search is still running",
                    {
                        "matches": [],
                        "scannedBytes": 0,
                        "truncated": True,
                        "truncationReason": "search_running",
                        "sessionId": session.session_id,
                        "continuation": (
                            "Use search_text_wait with this sessionId; do not restart "
                            "the search."
                        ),
                    },
                ),
                "code": "search_running",
            }
        with self._search_lock:
            self._search_sessions.pop(session.session_id, None)
        if session.thread is not None:
            session.thread.join(timeout=0)
        if session.error is not None:
            raise session.error
        result = session.result
        assert result is not None
        return _success(
            tool_name,
            "Searched text",
            {
                "matches": [
                    {
                        "path": _project_read_path(session.resolved, match.path),
                        "line": match.line,
                        "column": match.column,
                        "preview": match.preview,
                    }
                    for match in result.matches
                ],
                "scannedBytes": result.scanned_bytes,
                "truncated": result.truncated,
                "truncationReason": result.truncation_reason,
            },
        )

    def _resolve_read_path(self, value: str) -> ResolvedAuthorizedPath:
        project = self._project_writer(value)
        if project is not None:
            return ResolvedAuthorizedPath(project.path, Path(value).relative_to(project.path).as_posix(), "project_root", True)
        if self.full_access:
            # Validate using the same canonical syntax, then scope the reader to the selected target.
            resolved = resolve_read_path(value, self.workspace.path, (Path("/"),))
            if resolved.authority != "workspace":
                candidate = resolved.root / resolved.relative_path
                root = candidate if candidate.is_dir() else candidate.parent
                return ResolvedAuthorizedPath(root, candidate.relative_to(root).as_posix(), "full_access", True)
            return resolved
        return resolve_read_path(
            value,
            self.workspace.path,
            tuple(self._active_skill_roots()),
        )

    @contextmanager
    def _authorized_reader(
        self, resolved: ResolvedAuthorizedPath
    ) -> Iterator[WorkspaceReader]:
        if resolved.authority == "workspace":
            yield self.reader
            return
        project = next((root for root in self.workspace.additional_roots if root.path == resolved.root), None)
        reader = WorkspaceReader(project or resolved.root)
        try:
            yield reader
        finally:
            reader.close()

    def _verify_root(self) -> None:
        if self.root_fd < 0:
            raise WorkspacePathError("workspace_unavailable")
        metadata = os.fstat(self.root_fd)
        if (
            metadata.st_dev,
            metadata.st_ino,
            metadata.st_uid,
        ) != (self.workspace.device, self.workspace.inode, self.workspace.owner):
            raise WorkspacePathError("workspace_identity_changed")
        if Path(_fd_path(self.root_fd)) != self.workspace.path:
            raise WorkspacePathError("workspace_identity_changed")

    def _verify_shell_workspace(self, cancel: threading.Event, *, deadline: float | None = None) -> None:
        try:
            self.workspace_index.refresh(
                self.root_fd,
                cancel,
                validate=self._validate_workspace_index_entry,
                open_directory=self._open_directory,
                deadline=(
                    deadline if deadline is not None else time.monotonic()
                    + SHELL_PREFLIGHT_DEADLINE_SECONDS
                ),
            )
        except WorkspaceIndexIncomplete:
            raise WorkspacePathError(
                "WORKSPACE_INDEX_INCOMPLETE"
            ) from None

    def _validate_workspace_index_entry(
        self,
        directory_fd: int,
        name: str,
        metadata: os.stat_result,
        relative: str,
        is_git: bool,
    ) -> None:
        if is_git:
            if local_files.is_link(metadata):
                raise WorkspacePathError("unsupported_workspace_entry")
            if stat.S_ISREG(metadata.st_mode):
                if metadata.st_nlink != 1:
                    raise WorkspacePathError(
                        "unsupported_workspace_hardlink"
                    )
            elif not stat.S_ISDIR(metadata.st_mode):
                raise WorkspacePathError("unsupported_workspace_entry")
            if metadata.st_uid != self.workspace.owner:
                raise WorkspacePathError("unsupported_workspace_entry")
            return
        if local_files.is_link(metadata):
            return
        if stat.S_ISDIR(metadata.st_mode):
            return
        if not stat.S_ISREG(metadata.st_mode):
            raise WorkspacePathError("unsupported_workspace_entry")
        if metadata.st_nlink != 1:
            raise WorkspacePathError("unsupported_workspace_hardlink")

    def _read_existing_for_change(
        self,
        path: str,
        cancel: threading.Event,
        *,
        allow_missing_parents: bool = False,
    ) -> tuple[bytes, int] | None:
        external = self._external_writers.get(path) or self._project_writer(path)
        if external is not None:
            with ToolExecutor(external) as reader:
                return reader._read_existing_for_change(
                    Path(path).relative_to(external.path).as_posix(), cancel,
                    allow_missing_parents=allow_missing_parents,
                )
        try:
            descriptor, _normalized = self._open_file(path)
        except WorkspacePathError as error:
            if error.code == "file_unavailable":
                return None
            if (
                allow_missing_parents
                and error.code == "workspace_boundary_violation"
                and _workspace_parent_is_missing(self.workspace.path, path)
            ):
                return None
            raise
        try:
            metadata = os.fstat(descriptor)
            mode = stat.S_IMODE(metadata.st_mode)
            if mode & 0o7000:
                raise WorkspacePathError("unsupported_file_mode")
            if metadata.st_nlink != 1:
                raise WorkspacePathError("unsupported_workspace_hardlink")
            if not local_files.owned_by_user(descriptor, metadata, allow_windows_administrators=True):
                raise WorkspacePathError("unsupported_file_owner")
            if getattr(metadata, "st_flags", 0) != 0:
                raise WorkspacePathError("unsupported_file_flags")
            content, _stable = _read_regular_file(descriptor, cancel, limit=MAX_EDIT_FILE_BYTES)
            return content, mode
        finally:
            os.close(descriptor)

    def _open_parent(
        self, parts: tuple[str, ...], *, create_missing: bool = False
    ) -> int:
        directory_fd = os.dup(self.root_fd)
        try:
            for part in parts[:-1]:
                next_fd = self._open_directory(
                    directory_fd, part, create_missing=create_missing
                )
                os.close(directory_fd)
                directory_fd = next_fd
            return directory_fd
        except Exception:
            os.close(directory_fd)
            raise

    def _verify_base_version(
        self,
        parent_fd: int,
        name: str,
        expected_sha256: str | None,
        cancel: threading.Event,
    ) -> None:
        descriptor = self._open_verified_base(
            parent_fd, name, expected_sha256, cancel
        )
        if descriptor >= 0:
            os.close(descriptor)

    def _open_verified_base(
        self,
        parent_fd: int,
        name: str,
        expected_sha256: str | None,
        cancel: threading.Event,
    ) -> int:
        try:
            descriptor = self._open_file_at(parent_fd, name)
        except WorkspacePathError as error:
            if expected_sha256 is None and error.code == "file_unavailable":
                return -1
            raise WorkspacePathError("file_version_conflict") from None
        try:
            content, _metadata = _read_regular_file(descriptor, cancel, limit=MAX_EDIT_FILE_BYTES)
        except Exception:
            os.close(descriptor)
            raise
        if (
            expected_sha256 is None
            or hashlib.sha256(content).hexdigest() != expected_sha256
        ):
            os.close(descriptor)
            raise WorkspacePathError("file_version_conflict")
        return descriptor

    def _open_file(
        self, value: str, *, root_fd: int | None = None
    ) -> tuple[int, str]:
        parts = _validate_relative_path(value)
        directory_fd = os.dup(self.root_fd if root_fd is None else root_fd)
        try:
            for part in parts[:-1]:
                next_fd = self._open_directory(directory_fd, part)
                os.close(directory_fd)
                directory_fd = next_fd
            descriptor = self._open_file_at(directory_fd, parts[-1])
        finally:
            os.close(directory_fd)
        return descriptor, "/".join(parts)

    @staticmethod
    def _open_directory(
        parent_fd: int, name: str, *, create_missing: bool = False
    ) -> int:
        try:
            return local_files.open_directory(name, dir_fd=parent_fd)
        except FileNotFoundError:
            if not create_missing:
                raise WorkspacePathError("workspace_boundary_violation") from None
            try:
                local_files.mkdir_at(name, parent_fd, 0o755)
                local_files.sync_directory(parent_fd)
            except FileExistsError:
                pass
            except OSError:
                raise WorkspacePathError("workspace_boundary_violation") from None
            try:
                return local_files.open_directory(name, dir_fd=parent_fd)
            except OSError:
                raise WorkspacePathError("workspace_boundary_violation") from None
        except OSError:
            raise WorkspacePathError("workspace_boundary_violation") from None

    @staticmethod
    def _open_file_at(parent_fd: int, name: str) -> int:
        try:
            descriptor = local_files.open_file(name, dir_fd=parent_fd)
        except FileNotFoundError:
            raise WorkspacePathError("file_unavailable") from None
        except OSError as error:
            code = (
                "unsupported_file_type"
                if error.errno in {errno.ELOOP, errno.EISDIR}
                else "file_unavailable"
            )
            raise WorkspacePathError(code) from None
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            os.close(descriptor)
            raise WorkspacePathError("unsupported_file_type")
        return descriptor


def _read_regular_file(
    descriptor: int, cancel: threading.Event, *, limit: int = MAX_FILE_BYTES
) -> tuple[bytes, os.stat_result]:
    before = os.fstat(descriptor)
    if not stat.S_ISREG(before.st_mode):
        raise WorkspacePathError("unsupported_file_type")
    if before.st_nlink != 1:
        raise WorkspacePathError("unsupported_file_hardlink")
    if before.st_size > limit:
        raise WorkspacePathError("file_too_large")
    chunks: list[bytes] = []
    remaining = limit + 1
    while remaining > 0:
        _check_cancel(cancel)
        chunk = os.read(descriptor, min(64 * 1024, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    content = b"".join(chunks)
    after = os.fstat(descriptor)
    if len(content) > limit:
        raise WorkspacePathError("file_too_large")
    if (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
        before.st_nlink,
    ) != (
        after.st_dev,
        after.st_ino,
        after.st_size,
        after.st_mtime_ns,
        after.st_nlink,
    ) or len(content) != before.st_size:
        raise WorkspacePathError("workspace_changed")
    return content, after


def resolve_read_path(
    value: str,
    workspace_root: Path,
    active_skill_roots: tuple[Path, ...],
) -> ResolvedAuthorizedPath:
    if (
        not isinstance(value, str)
        or not value
        or "\x00" in value
        or ("\\" in value and not local_files.WINDOWS)
        or any(ord(character) < 32 or ord(character) == 127 for character in value)
    ):
        raise WorkspacePathError("workspace_boundary_violation")
    candidate = Path(value)
    if ".." in candidate.parts or (candidate.anchor and not candidate.is_absolute()):
        raise WorkspacePathError("workspace_boundary_violation")
    workspace_root = Path(workspace_root)
    if not candidate.is_absolute():
        return ResolvedAuthorizedPath(
            workspace_root,
            "." if value == "." else candidate.as_posix(),
            "workspace",
            True,
        )

    roots: list[tuple[Path, Literal["active_skill", "workspace"], bool]] = [
        (Path(root), "active_skill", False)
        for root in active_skill_roots
    ]
    roots.append((workspace_root, "workspace", True))
    for root, authority, writable in sorted(
        roots, key=lambda item: len(item[0].parts), reverse=True
    ):
        if candidate == root or root in candidate.parents:
            relative = candidate.relative_to(root).as_posix()
            return ResolvedAuthorizedPath(
                root,
                relative or ".",
                authority,
                writable,
            )
    raise WorkspacePathError("path_outside_authorized_roots")


def _project_read_path(
    resolved: ResolvedAuthorizedPath, relative_path: str
) -> str:
    if resolved.authority == "workspace":
        return relative_path
    projected = (resolved.root / relative_path).as_posix()
    if relative_path.endswith("/"):
        projected += "/"
    return projected


def resolve_workspace_write_path(value: str, workspace_root: Path) -> str:
    try:
        resolved = resolve_read_path(value, workspace_root, ())
    except WorkspacePathError as error:
        if error.code == "path_outside_authorized_roots":
            raise WorkspacePathError("workspace_boundary_violation") from None
        raise
    return "/".join(_validate_relative_path(resolved.relative_path))


def _validate_relative_path(value: str) -> tuple[str, ...]:
    if (
        not value
        or len(value) > 4096
        or any(ord(character) < 32 or ord(character) == 127 for character in value)
    ):
        raise WorkspacePathError("workspace_boundary_violation")
    path = Path(value)
    if path.anchor or ".." in path.parts or not local_files.valid_relative_parts(path.parts):
        raise WorkspacePathError("workspace_boundary_violation")
    parts = tuple(part for part in path.parts if part not in {"", "."})
    if not parts:
        raise WorkspacePathError("workspace_boundary_violation")
    return parts


def reject_protected_metadata_spelling(parts: tuple[str, ...]) -> None:
    """Reject `.GIT`-style aliases of protected metadata before authorization.

    Case-insensitive volumes open them as the protected directory, while
    permission checks compare exact names.
    """
    if any(
        part not in _PROTECTED_WORKSPACE_METADATA_NAMES
        and part.casefold() in _PROTECTED_WORKSPACE_METADATA_NAMES
        for part in parts
    ):
        raise WorkspacePathError("workspace_boundary_violation")


def require_canonical_write_target(path: Path) -> None:
    """External write targets must use the existing on-disk spelling."""
    existing = path
    while not existing.exists():
        if existing.parent == existing:
            raise WorkspacePathError("workspace_boundary_violation")
        existing = existing.parent
    try:
        canonical = local_files.canonical_path(existing)
    except (OSError, RuntimeError):
        raise WorkspacePathError("workspace_boundary_violation") from None
    if canonical != existing:
        raise WorkspacePathError("workspace_boundary_violation")


def _is_protected_workspace_metadata_path(
    path: Path, workspace_root: Path
) -> bool:
    try:
        relative = path.relative_to(workspace_root)
    except ValueError:
        return False
    parts = (part.casefold() for part in relative.parts) if local_files.WINDOWS else relative.parts
    return any(part in _PROTECTED_WORKSPACE_METADATA_NAMES for part in parts)


_MISSING = object()


def _make_patch_change(
    *,
    path: str,
    candidate: bytes,
    existing: tuple[bytes, int] | None,
    mode: int,
    kind: Literal["add", "update", "delete", "move"],
    delete: bool = False,
    old_path: str | None = None,
    new_path: str | None = None,
    create_missing_parent: bool = False,
    destination: tuple[bytes, int] | None = None,
    destination_mode: int = 0o644,
) -> FileChange:
    old_content = None if existing is None else existing[0]
    base_sha256 = (
        None if existing is None else hashlib.sha256(existing[0]).hexdigest()
    )
    destination_base_sha256 = (
        None
        if destination is None
        else hashlib.sha256(destination[0]).hexdigest()
    )
    destination_old_content = None if destination is None else destination[0]
    return FileChange(
        path=path,
        content=candidate,
        base_sha256=base_sha256,
        mode=mode,
        diff=_patch_diff(
            path, old_content, candidate, new_path, delete=delete
        ),
        delete=delete,
        kind=kind,
        old_content=old_content,
        old_path=old_path,
        new_path=new_path,
        create_missing_parent=create_missing_parent,
        destination_base_sha256=destination_base_sha256,
        destination_mode=destination_mode,
        destination_old_content=destination_old_content,
    )


def _patch_diff(
    path: str,
    old_content: bytes | None,
    new_content: bytes,
    move_path: str | None = None,
    *,
    delete: bool = False,
) -> str:
    old_text = _decode_patch_bytes(old_content) or ""
    new_text = _decode_patch_bytes(new_content) or ""
    fromfile = "/dev/null" if old_content is None else f"a/{path}"
    tofile = "/dev/null" if delete else (
        f"b/{move_path or path}"
    )
    diff = _build_change_diff(old_text, new_text, fromfile, tofile)
    if not diff and old_content is None:
        return f"--- /dev/null\n+++ b/{move_path or path}\n"
    if move_path is not None and diff:
        lines = diff.splitlines(keepends=True)
        if len(lines) >= 2:
            lines[1] = f"+++ b/{move_path}\n"
            diff = "".join(lines)
    return diff


def _decode_patch_bytes(value: bytes | None) -> str | None:
    if value is None:
        return None
    return value.decode("utf-8", errors="strict")


def _validate_patch_content(content: bytes) -> None:
    try:
        text = content.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise WorkspacePathError("invalid_utf8") from None
    if _has_unsupported_text_control(text):
        raise WorkspacePathError("unsupported_text_content")


def _format_prepare_path_error(code: str, path: str | None) -> str:
    target = f" for {path}" if path else ""
    reasons = {
        "file_unavailable": (
            "target file does not exist or cannot be opened; "
            "use *** Add File to create a new file or verify the path"
        ),
        "unsupported_file_owner": (
            "target file owner is not permitted for the current user"
        ),
        "unsupported_workspace_hardlink": (
            "hard-linked files cannot be edited safely"
        ),
        "unsupported_file_hardlink": (
            "hard-linked files cannot be edited safely"
        ),
        "workspace_boundary_violation": (
            "path is outside the allowed workspace boundary or uses an unsupported path"
        ),
        "permission_not_requestable": (
            "writing to this path is not permitted by the active workspace permissions"
        ),
        "file_too_large": (
            "file exceeds the maximum editable size limit"
        ),
        "unsupported_text_content": (
            "file contains unsupported binary or control characters"
        ),
        "unsupported_file_type": (
            "target is not a regular file"
        ),
        "unsupported_file_mode": (
            "target file has unsupported special permission bits"
        ),
        "unsupported_file_flags": (
            "target file has unsupported filesystem flags"
        ),
    }
    reason = reasons.get(code)
    if reason is None:
        return f"File change could not be prepared{target}: {code}"
    return f"File change could not be prepared{target} ({code}): {reason}."


def _file_change_committed(result: dict[str, object]) -> bool:
    return result.get("outcome") == "success" and result.get("code") != "no_changes"


def _delta_for_file_change(change: FileChange) -> AppliedPatchChange:
    if change.kind == "delete":
        new_content = None
    else:
        new_content = _decode_patch_bytes(change.content)
    return AppliedPatchChange(
        path=change.path,
        kind=change.kind,
        old_path=change.old_path,
        new_path=change.new_path,
        old_content=_decode_patch_bytes(change.old_content),
        new_content=new_content,
    )


_PATCH_SYNTAX_ERROR_LIMIT = 16


def _new_syntax_errors(delta: AppliedPatchDelta) -> list[dict[str, object]]:
    """Parse errors a committed patch introduced, as a hint for the next step.

    The files are already written, so this check never changes the outcome.
    """
    found: list[dict[str, object]] = []
    for change in delta.changes:
        if change.new_content is None or len(found) >= _PATCH_SYNTAX_ERROR_LIMIT:
            continue
        path = change.new_path or change.path
        try:
            issues = syntax_errors(path, change.new_content)
            # A file that did not parse before the patch says nothing about
            # it: the error was already there, or the grammar trails the language.
            if not issues or (
                change.old_content is not None
                and syntax_errors(change.old_path or change.path, change.old_content)
            ):
                continue
        except Exception:
            logger.debug("patch_syntax_check_failed", exc_info=True)
            continue
        found.extend(
            {"path": path, "line": issue.line, "column": issue.column, "message": issue.message}
            for issue in issues
        )
    return found[:_PATCH_SYNTAX_ERROR_LIMIT]


def _delta_summary(change: AppliedPatchChange) -> str:
    if change.kind == "add":
        return f"A {change.path}"
    if change.kind == "delete":
        return f"D {change.path}"
    if change.kind == "move":
        return f"M {change.old_path or change.path} -> {change.new_path or change.path}"
    return f"M {change.path}"


def _patch_failure_with_delta(
    result: dict[str, object], delta: AppliedPatchDelta
) -> dict[str, object]:
    failed = dict(result)
    data = failed.get("data")
    merged = dict(data) if isinstance(data, dict) else {}
    merged["changes"] = delta.as_dicts()
    if delta.changes and "path" not in merged:
        merged["path"] = delta.changes[-1].path
    failed["data"] = merged
    return failed


def _workspace_parent_is_missing(root: Path, path: str) -> bool:
    parts = tuple(part for part in path.split("/") if part)
    if len(parts) <= 1:
        return False
    return not root.joinpath(*parts[:-1]).exists()


def _build_change_diff(
    original: str,
    candidate: str,
    fromfile: str,
    tofile: str,
) -> str:
    records = list(
        difflib.unified_diff(
            original.splitlines(),
            candidate.splitlines(),
            fromfile=fromfile,
            tofile=tofile,
            lineterm="",
        )
    )
    before_newline = original.endswith("\n")
    after_newline = candidate.endswith("\n")
    if not records:
        if original == candidate:
            return ""
        records = [f"--- {fromfile}", f"+++ {tofile}"]
    diff = "\n".join(records) + "\n"
    if before_newline != after_newline:
        before = "present" if before_newline else "absent"
        after = "present" if after_newline else "absent"
        diff += f"\\ Eidos EOF newline: before={before}, after={after}\n"
    before_endings = _line_ending_summary(original)
    after_endings = _line_ending_summary(candidate)
    if before_endings != after_endings:
        diff += (
            "\\ Eidos line endings: "
            f"before={before_endings}, after={after_endings}\n"
        )
    return diff


def _line_ending_summary(value: str) -> str:
    crlf = value.count("\r\n")
    without_crlf = value.replace("\r\n", "")
    lf = without_crlf.count("\n")
    cr = without_crlf.count("\r")
    endings = [
        f"{label}:{count}"
        for label, count in (("CRLF", crlf), ("LF", lf), ("CR", cr))
        if count
    ]
    return "+".join(endings) if endings else "none"


def _has_unsupported_text_control(value: str) -> bool:
    return any(
        character not in {"\n", "\r", "\t"}
        and (ord(character) < 0x20 or 0x7F <= ord(character) <= 0x9F)
        for character in value
    )


def _check_cancel(cancel: threading.Event) -> None:
    if cancel.is_set():
        raise ToolCancelled


def _check_budget(cancel: threading.Event, deadline: float) -> None:
    _check_cancel(cancel)
    if time.monotonic() >= deadline:
        raise WorkspacePathError("tool_timeout")


def _success(
    tool_name: str, summary: str, data: dict[str, object]
) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "toolContractVersion": 1,
        "toolName": tool_name,
        "outcome": "success",
        "code": "ok",
        "summary": summary,
        "data": data,
        "sideEffectsMayExist": False,
        "reconciliationRequired": False,
    }


def _error(tool_name: str, code: str, summary: str) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "toolContractVersion": 1,
        "toolName": tool_name,
        "outcome": "error",
        "code": code,
        "summary": summary,
        "data": {},
        "sideEffectsMayExist": False,
        "reconciliationRequired": False,
    }


def _commit_error(
    tool_name: str,
    code: str,
    summary: str,
    *,
    side_effects: bool,
    path: str | None = None,
    sha256: str | None = None,
) -> dict[str, object]:
    data: dict[str, object] = {}
    if path is not None:
        data["path"] = path
    if sha256 is not None:
        data["sha256"] = sha256
    return {
        "schemaVersion": 1,
        "toolContractVersion": 1,
        "toolName": tool_name,
        "outcome": "error",
        "code": code,
        "summary": summary,
        "data": data,
        "sideEffectsMayExist": side_effects,
        "reconciliationRequired": side_effects,
    }


def _fd_path(descriptor: int) -> str:
    try:
        return str(local_files.descriptor_path(descriptor))
    except (AttributeError, OSError, UnicodeDecodeError):
        raise WorkspacePathError("workspace_identity_unavailable") from None
