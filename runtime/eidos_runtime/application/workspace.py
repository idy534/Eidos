from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
import threading
import base64
import hashlib
from typing import Protocol

from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.protocol.search import FileFindRequest, FileFindResponse
from eidos_runtime.db.database import WorkspaceIdentity
from eidos_runtime.domain.project import Project
from eidos_runtime.domain.session import SessionExecutionMode, SessionProjection
from eidos_runtime.git.errors import WorktreeError
from eidos_runtime.protocol.methods import (
    WorkspaceFindFilesRequestDto,
    WorkspaceFindFilesResponseDto,
    WorkspaceReadAssetRequestDto,
    WorkspaceReadAssetResponseDto,
    WorkspaceListDirectoryRequestDto,
    WorkspaceListDirectoryResponseDto,
    WorkspaceReadFilePreviewRequestDto,
    WorkspaceReadFilePreviewResponseDto,
)
from eidos_runtime.workspace.discovery_scope import DiscoveryScopeError
from eidos_runtime.workspace.recorded_identity import current_session_root
from eidos_runtime.workspace.reader import (
    WorkspacePathError,
    WorkspaceReader,
    capture_directory_identity,
    capture_workspace_identity,
    file_version,
    preview_mime,
    is_workspace_discoverable_path,
)
from eidos_runtime.repo_intelligence.watcher import (
    RepositoryChange,
    RepositoryWatchController,
)
class WorkspaceSessionRepository(Protocol):
    def read_session_projection(self, session_id: str) -> SessionProjection | None: ...


class WorkspaceWorktreePort(Protocol):
    def execution_identity(self, worktree_id: str) -> WorkspaceIdentity: ...

    def project(self, project_id: str) -> Project: ...


@dataclass
class _WorkspaceWatch:
    root: Path
    stop: threading.Event
    thread: threading.Thread


class WorkspaceExplorerApplication:
    def __init__(
        self,
        sessions: WorkspaceSessionRepository,
        *,
        worktree_manager: WorkspaceWorktreePort,
        scan_text,
        on_changes: Callable[[str, tuple[RepositoryChange, ...], Path], None] | None = None,
        watch_factory: Callable[[Path], RepositoryWatchController] = RepositoryWatchController,
    ) -> None:
        self._sessions = sessions
        self._worktree_manager = worktree_manager
        self._scan_text = scan_text
        self._on_changes = on_changes
        self._watch_factory = watch_factory
        self._watches: dict[str, _WorkspaceWatch] = {}
        self._watch_lock = threading.RLock()

    def list_directory(
        self, request: WorkspaceListDirectoryRequestDto
    ) -> WorkspaceListDirectoryResponseDto:
        try:
            identity = self._execution_identity(
                request.session_id, request.workspace_root, request.project_id
            )
            self._ensure_watch(request.session_id, identity.path)
            with WorkspaceReader(identity) as reader:
                listing = reader.list_directory(request.path, limit=request.limit)
            return WorkspaceListDirectoryResponseDto.model_validate({
                "path": listing.path,
                "entries": [
                    {
                        "name": entry.name,
                        "relativePath": entry.relative_path,
                        "kind": entry.kind,
                        **(
                            {"sizeBytes": entry.size_bytes}
                            if entry.size_bytes is not None else {}
                        ),
                    }
                    for entry in listing.entries
                ],
                "truncated": listing.truncated,
            })
        except (WorkspacePathError, DiscoveryScopeError) as error:
            raise ApplicationError(_workspace_error_code(error)) from error

    def find_files(
        self, request: WorkspaceFindFilesRequestDto
    ) -> WorkspaceFindFilesResponseDto:
        try:
            identity = self._execution_identity(
                request.session_id, request.workspace_root, request.project_id
            )
            self._ensure_watch(request.session_id, identity.path)
            with WorkspaceReader(identity) as reader:
                result = reader.find_files(request.query, limit=request.limit)
            return WorkspaceFindFilesResponseDto.model_validate({
                "entries": [
                    {
                        "name": entry.name,
                        "relativePath": entry.relative_path,
                        "kind": entry.kind,
                        **(
                            {"sizeBytes": entry.size_bytes}
                            if entry.size_bytes is not None else {}
                        ),
                    }
                    for entry in result.entries
                ],
                "truncated": result.truncated,
            })
        except (WorkspacePathError, DiscoveryScopeError) as error:
            raise ApplicationError(_workspace_error_code(error)) from error

    def read_file_for_find(self, request: FileFindRequest) -> FileFindResponse:
        try:
            identity = self._execution_identity(request.session_id, request.workspace_root)
            with WorkspaceReader(identity) as reader:
                preview = reader.read_preview(request.path, limit=64 * 1024)
                data, metadata, _, _ = reader.read_file_bytes(
                    request.path, limit=min(192 * 1024, 2 * 1024 * 1024 - request.offset),
                    allow_truncation=True, offset=request.offset,
                )
            if preview.version != request.version:
                raise ApplicationError("WORKSPACE_FILE_CHANGED")
            if file_version(metadata) != request.version:
                raise ApplicationError("WORKSPACE_FILE_CHANGED")
            if preview.kind not in {"text", "code", "markdown", "html"}:
                raise ApplicationError("WORKSPACE_PREVIEW_UNSUPPORTED")
            return FileFindResponse.model_validate({
                "path": preview.path, "kind": preview.kind, "sizeBytes": preview.size_bytes,
                "version": preview.version, "language": preview.language,
                "data": base64.b64encode(data).decode("ascii"),
                "nextOffset": request.offset + len(data),
                "complete": request.offset + len(data) == metadata.st_size,
            })
        except (WorkspacePathError, DiscoveryScopeError) as error:
            raise ApplicationError(_workspace_error_code(error)) from error

    def read_file_preview(
        self, request: WorkspaceReadFilePreviewRequestDto
    ) -> WorkspaceReadFilePreviewResponseDto:
        try:
            identity = self._execution_identity(
                request.session_id, request.workspace_root, request.project_id
            )
            with WorkspaceReader(identity) as reader:
                preview = reader.read_preview(request.path)
            return WorkspaceReadFilePreviewResponseDto.model_validate({
                "path": preview.path,
                "kind": preview.kind,
                "sizeBytes": preview.size_bytes,
                "truncated": preview.truncated,
                "version": preview.version,
                "mimeType": preview.mime_type,
                **({"content": preview.content} if preview.content is not None else {}),
                **({"language": preview.language} if preview.language is not None else {}),
                **({"reason": preview.reason} if preview.reason is not None else {}),
            })
        except (WorkspacePathError, DiscoveryScopeError) as error:
            raise ApplicationError(_workspace_error_code(error)) from error

    def read_asset(self, request: WorkspaceReadAssetRequestDto) -> WorkspaceReadAssetResponseDto:
        try:
            identity = self._execution_identity(
                request.session_id, request.workspace_root, request.project_id
            )
            if str(identity.path) != request.execution_root:
                raise ApplicationError("WORKSPACE_IDENTITY_CHANGED")
            workspace_version = hashlib.sha256(str((identity.device, identity.inode, identity.owner)).encode()).hexdigest()
            if request.workspace_version is not None and request.workspace_version != workspace_version:
                raise ApplicationError("WORKSPACE_IDENTITY_CHANGED")
            self._ensure_watch(request.session_id, identity.path)
            mime = preview_mime(Path(request.path).suffix)
            if mime is None:
                raise ApplicationError("WORKSPACE_PREVIEW_UNSUPPORTED")
            with WorkspaceReader(identity) as reader:
                data, metadata, _, _ = reader.read_file_bytes(
                    request.path, limit=192 * 1024, allow_truncation=True, offset=request.offset,
                )
                if metadata.st_size > 32 * 1024 * 1024:
                    raise ApplicationError("WORKSPACE_FILE_TOO_LARGE")
                version = file_version(metadata)
                if request.version is not None and request.version != version:
                    raise ApplicationError("WORKSPACE_FILE_CHANGED")
                if mime.startswith("text/") or mime in {"application/json", "image/svg+xml"}:
                    full, checked, _, _ = reader.read_file_bytes(request.path, limit=2 * 1024 * 1024)
                    if file_version(checked) != version:
                        raise ApplicationError("WORKSPACE_FILE_CHANGED")
                    full.decode("utf-8-sig", errors="strict")
            return WorkspaceReadAssetResponseDto(
                data=base64.b64encode(data).decode("ascii"), version=version, workspaceVersion=workspace_version,
                mimeType=mime, sizeBytes=metadata.st_size,
                nextOffset=request.offset + len(data),
                complete=request.offset + len(data) == metadata.st_size,
            )
        except UnicodeDecodeError as error:
            raise ApplicationError("WORKSPACE_PREVIEW_UNSUPPORTED") from error
        except (WorkspacePathError, DiscoveryScopeError) as error:
            raise ApplicationError(_workspace_error_code(error)) from error

    def project_skill_workspace(
        self, session_id: str | None, project_id: str | None = None,
    ) -> Path | None:
        """The workspace whose project Skills a Session's next Run reads.

        A draft has no Session yet and reads its Project's root. Projectless
        Sessions have no project Skills, and listing never fails on a
        workspace that cannot be resolved: it only leaves them out.
        """
        projection = (
            self._sessions.read_session_projection(session_id)
            if session_id is not None and not session_id.startswith("draft-")
            else None
        )
        try:
            if projection is not None:
                if projection.project is None:
                    return None
                return self._execution_identity(projection.session.id).path
            if project_id:
                return capture_directory_identity(
                    self._worktree_manager.project(project_id).workspace_root
                ).path
        except (ApplicationError, WorktreeError, OSError, ValueError):
            return None
        return None

    def _execution_identity(
        self,
        session_id: str,
        workspace_root: str | None = None,
        project_id: str | None = None,
    ) -> WorkspaceIdentity:
        projection = self._sessions.read_session_projection(session_id)
        if projection is None:
            # A draft request is bound to the saved Project selected by the user.
            if project_id:
                try:
                    project = self._worktree_manager.project(project_id)
                    selected = next((root for root in project.roots if root.path == workspace_root), None)
                    identity = capture_directory_identity(selected.path if selected else project.workspace_root)
                except WorktreeError as error:
                    raise ApplicationError("RESOURCE_NOT_FOUND", str(error)) from error
                if workspace_root:
                    supplied = capture_directory_identity(workspace_root)
                    if (
                        supplied.path,
                        supplied.device,
                        supplied.inode,
                        supplied.owner,
                    ) != (
                        identity.path,
                        identity.device,
                        identity.inode,
                        identity.owner,
                    ):
                        raise ApplicationError("WORKSPACE_IDENTITY_CHANGED")
                return identity
            # Keep the existing root-only compatibility path for non-draft callers.
            if workspace_root and not session_id.startswith("draft-"):
                return capture_workspace_identity(workspace_root)
            raise ApplicationError("RESOURCE_NOT_FOUND")
        if projection.session.roots:
            roots = tuple(current_session_root(root) for root in projection.session.roots)
            selected = None
            for root in roots:
                path = Path(root.path)
                managed = projection.session.execution_mode is SessionExecutionMode.WORKTREE and projection.worktree is not None and root.repository_root == projection.worktree.repository_root
                if managed:
                    worktree_identity = self._worktree_manager.execution_identity(
                        projection.worktree.worktree_id
                    )
                    relative = path.relative_to(root.repository_root)
                    try:
                        with WorkspaceReader(worktree_identity) as reader:
                            identity = reader.capture_directory_identity(
                                relative.as_posix()
                            )
                    except WorkspacePathError as error:
                        raise ApplicationError("WORKSPACE_IDENTITY_CHANGED") from error
                    identity = replace(
                        identity,
                        git_dir=worktree_identity.git_dir,
                        git_common_dir=worktree_identity.git_common_dir,
                        git_dir_identity=worktree_identity.git_dir_identity,
                        git_common_identity=root.git_common_identity,
                    )
                    path = identity.path
                else:
                    identity = WorkspaceIdentity(
                        path=path,
                        device=root.device,
                        inode=root.inode,
                        owner=root.owner,
                        git_dir=Path(root.git_dir) if root.git_dir else None,
                        git_common_dir=Path(root.git_common_dir) if root.git_common_dir else None,
                        git_dir_identity=root.git_dir_identity,
                        git_common_identity=root.git_common_identity,
                    )
                if workspace_root == str(path) or (selected is None and root == roots[0]):
                    if workspace_root == str(path):
                        return replace(identity, root_id=root.id)
                    selected = replace(identity, root_id=root.id)
            if workspace_root and workspace_root != projection.session.workspace_root:
                raise ApplicationError("WORKSPACE_BOUNDARY_VIOLATION")
            if selected is not None:
                return selected
        if projection.session.execution_mode is SessionExecutionMode.WORKTREE:
            if projection.worktree is None:
                raise ApplicationError("WORKTREE_INVALID")
            try:
                return self._worktree_manager.execution_identity(
                    projection.worktree.worktree_id
                )
            except WorktreeError as error:
                raise ApplicationError("WORKTREE_INVALID", str(error)) from error
        return capture_workspace_identity(projection.session.workspace_root)

    def close(self) -> None:
        with self._watch_lock:
            watches = tuple(self._watches.values())
            self._watches.clear()
        for watch in watches:
            watch.stop.set()
        for watch in watches:
            watch.thread.join(timeout=3)
            if watch.thread.is_alive():
                raise RuntimeError("workspace watcher did not stop")

    def _ensure_watch(self, session_id: str, root: Path) -> None:
        if self._on_changes is None:
            return
        with self._watch_lock:
            watch_key = session_id + "\0" + str(root)
            current = self._watches.get(watch_key)
            if current is not None and current.root == root:
                return
            if current is not None:
                current.stop.set()
                current.thread.join(timeout=3)
                if current.thread.is_alive():
                    raise RuntimeError("workspace watcher did not stop")
            stop = threading.Event()
            controller = self._watch_factory(root)
            thread = threading.Thread(
                name=f"workspace-watch-{session_id}",
                target=controller.run,
                args=(
                    stop,
                    lambda changes: self._on_changes_for_session(session_id, changes, root),
                ),
            )
            self._watches[watch_key] = _WorkspaceWatch(root, stop, thread)
            thread.start()

    def _on_changes_for_session(
        self, session_id: str, changes: tuple[RepositoryChange, ...], root: Path
    ) -> None:
        callback = self._on_changes
        if callback is not None:
            visible = tuple(
                change for change in changes
                if is_workspace_discoverable_path(change.path)
            )
            if visible:
                callback(session_id, visible, root)


def _workspace_error_code(error: Exception) -> str:
    code = getattr(error, "code", str(error))
    return {
        "sensitive_path": "WORKSPACE_SENSITIVE_PATH",
        "workspace_unavailable": "WORKSPACE_UNAVAILABLE",
        "workspace_identity_changed": "WORKSPACE_IDENTITY_CHANGED",
        "workspace_read_timeout": "WORKSPACE_READ_TIMEOUT",
        "file_too_large": "WORKSPACE_FILE_TOO_LARGE",
        "file_unavailable": "WORKSPACE_FILE_NOT_FOUND",
        "invalid_directory_limit": "INVALID_PARAMS",
    }.get(str(code), "WORKSPACE_BOUNDARY_VIOLATION")


__all__ = ["WorkspaceExplorerApplication"]
