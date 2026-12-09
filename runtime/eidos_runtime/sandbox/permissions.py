from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from enum import StrEnum
import hashlib
import json
import os
from pathlib import Path, PurePath
import stat
import sys
from typing import Literal

from pydantic import Field, StrictStr, field_validator, model_validator

from eidos_runtime.protocol.schemas import ClosedModel


_RUNTIME_RESOURCE_ROOT = Path(__file__).resolve().parents[1] / "resources"


class SandboxPermissions(StrEnum):
    USE_DEFAULT = "use_default"
    REQUIRE_ESCALATED = "require_escalated"
    WITH_ADDITIONAL_PERMISSIONS = "with_additional_permissions"


class FileSystemAccessMode(StrEnum):
    READ = "read"
    WRITE = "write"
    EXECUTE = "execute"
    DENY = "deny"


class FileSystemPermissionEntry(ClosedModel):
    path: StrictStr
    access: FileSystemAccessMode
    recursive: bool = True

    @field_validator("path")
    @classmethod
    def absolute_normal_path(cls, value: str) -> str:
        if "\x00" in value or not Path(value).is_absolute():
            raise ValueError("permission path must be absolute")
        return os.path.normpath(value)


class NetworkPermissions(ClosedModel):
    enabled: bool | None = None


class AdditionalPermissionProfile(ClosedModel):
    file_system: tuple[FileSystemPermissionEntry, ...] = Field(
        default=(), alias="fileSystem"
    )
    network: NetworkPermissions | None = None

    @property
    def is_empty(self) -> bool:
        return not self.file_system and (
            self.network is None or self.network.enabled is None
        )

    def validate_for(self, mode: SandboxPermissions) -> None:
        if (
            mode is not SandboxPermissions.WITH_ADDITIONAL_PERMISSIONS
            or self.is_empty
        ):
            raise ValueError("additional_permissions do not match sandbox mode")


def canonical_permissions(
    profile: AdditionalPermissionProfile | None,
) -> AdditionalPermissionProfile | None:
    """Bind requested paths to their current on-disk spelling before policy.

    Raises OSError when a path is unavailable or has no single location.
    """
    if profile is None:
        return None
    return profile.model_copy(update={"file_system": tuple(
        entry.model_copy(update={"path": str(local_files.canonical_path(entry.path))})
        for entry in profile.file_system
    )})


def current_grants(
    granted: AdditionalPermissionProfile | None,
) -> AdditionalPermissionProfile | None:
    """Keep Run grant entries that still name their approved location.

    A grant directory that was removed or replaced by a link no longer
    describes what the user approved. Dropping it only narrows access, keeps
    the Run usable, and lets the model request the new location again.
    """
    if granted is None:
        return None
    kept = []
    for entry in granted.file_system:
        try:
            if str(local_files.canonical_path(entry.path)) == entry.path:
                kept.append(entry)
        except (OSError, RuntimeError):
            continue
    if len(kept) == len(granted.file_system):
        return granted
    return granted.model_copy(update={"file_system": tuple(kept)})


def _canonical_policy_path(path: Path) -> Path:
    """Protected roots may not exist yet; existing ones use the disk spelling."""
    try:
        return local_files.canonical_path(path)
    except (OSError, RuntimeError):
        return path.resolve(strict=False)


def merge_permissions(
    *profiles: AdditionalPermissionProfile | None,
) -> AdditionalPermissionProfile:
    entries = []
    network = None
    for profile in profiles:
        if profile is None:
            continue
        for entry in profile.file_system:
            if entry not in entries:
                entries.append(entry)
        if profile.network is not None and profile.network.enabled is not None:
            network = profile.network
    return AdditionalPermissionProfile(fileSystem=tuple(entries), network=network)

class MaterializedFileSystemPermissionEntry(ClosedModel):
    requested_path: StrictStr = Field(alias="requestedPath")
    resolved_path: StrictStr = Field(alias="resolvedPath")
    access: FileSystemAccessMode
    recursive: bool = True
    source: Literal[
        "base",
        "additional",
        "permanent_deny",
        "hard_deny",
        "protected_write",
        "active_skill",
    ]


class BasePermissionProfile(ClosedModel):
    full_access: bool = Field(default=False, alias="fullAccess")
    workspace_roots: tuple[StrictStr, ...] = Field(alias="workspaceRoots")
    entries: tuple[FileSystemPermissionEntry, ...]
    permanent_denies: tuple[FileSystemPermissionEntry, ...] = Field(
        default=(), alias="permanentDenies"
    )
    hard_confidentiality_denies: tuple[FileSystemPermissionEntry, ...] = Field(
        default=(), alias="hardConfidentialityDenies"
    )
    network_enabled: bool = Field(default=False, alias="networkEnabled")
    runtime_roots: tuple[StrictStr, ...] = Field(default=(), alias="runtimeRoots")
    protected_metadata_paths: tuple[StrictStr, ...] = Field(
        default=(), alias="protectedMetadataPaths"
    )
    protected_write_paths: tuple[StrictStr, ...] = Field(
        default=(), alias="protectedWritePaths"
    )
    active_skill_roots: tuple[StrictStr, ...] = Field(
        default=(), alias="activeSkillRoots"
    )
    approval_write_roots: tuple[StrictStr, ...] = Field(
        default=(), alias="approvalWriteRoots"
    )

    def with_full_access(self) -> "BasePermissionProfile":
        """Only the user-confirmed Run policy factory selects this profile."""
        return self.model_copy(update={
            "full_access": True, "network_enabled": True,
            "entries": () if local_files.WINDOWS else (
                FileSystemPermissionEntry(path="/", access=FileSystemAccessMode.WRITE),
            ),
            "permanent_denies": (), "hard_confidentiality_denies": (),
            "protected_metadata_paths": (), "protected_write_paths": (),
            "approval_write_roots": (),
        })

    @classmethod
    def for_workspace(
        cls,
        *,
        workspace_root: Path,
        additional_roots: tuple[Path, ...] = (),
        protected_paths: tuple[Path, ...] = (),
        protected_write_paths: tuple[Path, ...] = (),
        hard_confidentiality_paths: tuple[Path, ...] = (),
        runtime_roots: tuple[Path, ...] = (),
        active_skill_roots: tuple[Path, ...] = (),
        approval_write_roots: tuple[Path, ...] = (),
    ) -> "BasePermissionProfile":
        workspace = workspace_root.resolve(strict=True)
        protected = tuple(_canonical_policy_path(path) for path in protected_paths)
        protected_write = tuple(
            _canonical_policy_path(path) for path in protected_write_paths
        )
        hard = tuple(
            _canonical_policy_path(path) for path in hard_confidentiality_paths
        )
        return cls(
            workspaceRoots=tuple(str(path) for path in (workspace, *additional_roots)),
            entries=tuple(FileSystemPermissionEntry(path=str(path), access=FileSystemAccessMode.WRITE) for path in (workspace, *additional_roots)),
            permanentDenies=tuple(
                FileSystemPermissionEntry(
                    path=str(path),
                    access=FileSystemAccessMode.DENY,
                )
                for path in protected
            ),
            hardConfidentialityDenies=tuple(
                FileSystemPermissionEntry(
                    path=str(path),
                    access=FileSystemAccessMode.DENY,
                )
                for path in hard
            ),
            runtimeRoots=tuple(
                str(path.resolve(strict=True))
                for path in runtime_roots
                if path.exists()
            ),
            protectedMetadataPaths=tuple(str(path) for path in protected),
            protectedWritePaths=tuple(str(path) for path in protected_write),
            activeSkillRoots=tuple(
                str(path.resolve(strict=True)) for path in active_skill_roots
            ),
            approvalWriteRoots=tuple(str(_canonical_policy_path(path)) for path in approval_write_roots),
        )


def base_permission_profile_for_workspace(
    workspace_root: Path,
    data_directory: Path | None,
) -> BasePermissionProfile:
    from eidos_runtime.resource_paths import managed_resource_directory, read_only_profile_directory
    # A CLI session keeps its state apart from the profile it borrows; both stay
    # private to the Agent (models.json, Desktop state and other CLI sessions).
    profile = read_only_profile_directory(data_directory) if data_directory is not None else None
    base = BasePermissionProfile.for_workspace(
        workspace_root=workspace_root,
        protected_paths=tuple(path for path in (data_directory, profile) if path is not None),
        protected_write_paths=(
            Path(__file__).resolve().parents[1],
            Path(sys.prefix).resolve(),
            Path(sys.base_prefix).resolve(),
            managed_resource_directory(),
            *(
                (data_directory / "skills" / ".system",)
                if data_directory is not None
                else ()
            ),
        ),
        approval_write_roots=(data_directory / "skills",) if data_directory is not None else (),
        runtime_roots=(_RUNTIME_RESOURCE_ROOT,),
    )
    return with_project_metadata_paths(base, tuple(
        str(workspace_root / name) for name in (".git", ".agents", ".eidos")
    ))


def with_project_metadata_paths(
    base: BasePermissionProfile, paths: tuple[str, ...],
) -> BasePermissionProfile:
    """Keep metadata denied by default while allowing scoped ordinary approval.

    Metadata must not turn the private data root or a Runtime root into an
    ordinary exception, including when the user's HOME is the workspace.
    """
    candidates = tuple(str(_canonical_policy_path(Path(path))) for path in paths)
    core_writes = tuple(Path(path) for path in base.protected_write_paths
                        if path not in base.approval_write_roots)
    ordinary = []
    for candidate in candidates:
        path = Path(candidate)
        if any(_paths_overlap(path, root) for root in core_writes):
            continue
        if any(_paths_overlap(path, Path(entry.path)) for entry in base.hard_confidentiality_denies):
            continue
        if any(
            _paths_overlap(path, Path(entry.path)) and not any(
                Path(root) != Path(entry.path) and Path(root).is_relative_to(entry.path)
                and path.is_relative_to(root) for root in base.workspace_roots
            ) for entry in base.permanent_denies
        ):
            continue
        ordinary.append(candidate)
    return base.model_copy(update={
        "protected_write_paths": tuple(dict.fromkeys((*base.protected_write_paths, *candidates))),
        "approval_write_roots": tuple(dict.fromkeys((*base.approval_write_roots, *ordinary))),
    })


class EffectivePermissionProfile(ClosedModel):
    full_access: bool = Field(default=False, alias="fullAccess")
    workspace_roots: tuple[StrictStr, ...] = Field(alias="workspaceRoots")
    entries: tuple[MaterializedFileSystemPermissionEntry, ...]
    permanent_denies: tuple[MaterializedFileSystemPermissionEntry, ...] = Field(
        alias="permanentDenies"
    )
    hard_confidentiality_denies: tuple[
        MaterializedFileSystemPermissionEntry, ...
    ] = Field(alias="hardConfidentialityDenies")
    network_enabled: bool = Field(alias="networkEnabled")
    runtime_roots: tuple[StrictStr, ...] = Field(alias="runtimeRoots")
    protected_metadata_paths: tuple[StrictStr, ...] = Field(
        alias="protectedMetadataPaths"
    )
    protected_write_paths: tuple[StrictStr, ...] = Field(
        alias="protectedWritePaths"
    )
    active_skill_roots: tuple[StrictStr, ...] = Field(
        default=(), alias="activeSkillRoots"
    )
    approval_write_roots: tuple[StrictStr, ...] = Field(
        default=(), alias="approvalWriteRoots"
    )
    profile_hash: StrictStr = Field(alias="profileHash")
    protected_overrides: tuple[MaterializedFileSystemPermissionEntry, ...] = Field(
        default=(), alias="protectedOverrides",
    )

    @model_validator(mode="after")
    def valid_hash(self) -> "EffectivePermissionProfile":
        if len(self.profile_hash) != 64:
            raise ValueError("invalid profile hash")
        return self

    def summary(self) -> dict[str, object]:
        additional = tuple(
            entry for entry in self.entries if entry.source == "additional"
        )
        return {
            "read": [
                entry.resolved_path
                for entry in additional
                if entry.access is FileSystemAccessMode.READ
            ],
            "write": [
                entry.resolved_path
                for entry in additional
                if entry.access is FileSystemAccessMode.WRITE
            ],
            "execute": [
                entry.resolved_path
                for entry in additional
                if entry.access is FileSystemAccessMode.EXECUTE
            ],
            "deny": [
                entry.resolved_path
                for entry in (*self.permanent_denies, *self.hard_confidentiality_denies)
            ],
            "activeSkillRoots": list(self.active_skill_roots),
            "networkEnabled": self.network_enabled,
            "fullAccess": self.full_access,
        }

    def allows_file_write(self, path: Path) -> bool:
        """Check a canonical file target, including unsandboxed helper targets."""
        if self.full_access:
            return path.is_absolute()
        if self.overrides_protection(path, FileSystemAccessMode.WRITE):
            return True
        approved = any(
            entry.source == "additional" and entry.access is FileSystemAccessMode.WRITE
            and (path == Path(entry.resolved_path) or (
                entry.recursive and path.is_relative_to(Path(entry.resolved_path))
            )) for entry in self.entries
        )
        matching_protected = tuple(
            Path(protected)
            for protected in self.protected_write_paths
            if path == Path(protected) or path.is_relative_to(Path(protected))
        )
        approved_exception = approved and all(
            is_approval_protected_write_exception(
                path,
                protected,
                self.approval_write_roots,
            )
            for protected in matching_protected
        )
        if (
            ".git" in path.parts
            and not any(
                path == Path(root) or path.is_relative_to(Path(root))
                for root in self.approval_write_roots
            )
        ) or (
            matching_protected
            and not approved_exception
        ):
            return False
        if any(path.is_relative_to(Path(root)) for root in (
            *self.approval_write_roots, *self.active_skill_roots,
        )) and not approved:
            return False
        for entry in (*self.permanent_denies, *self.hard_confidentiality_denies):
            blocked = Path(entry.resolved_path)
            if path == blocked or (entry.recursive and path.is_relative_to(blocked)):
                # The compiler also permits managed workspaces inside Eidos data.
                if entry.source == "permanent_deny" and (any(
                    Path(root) != blocked
                    and Path(root).is_relative_to(blocked)
                    and path.is_relative_to(Path(root))
                    for root in self.workspace_roots
                ) or (approved and is_approval_write_exception(path, blocked, self.approval_write_roots))):
                    continue
                return False
        return any(
            entry.access is FileSystemAccessMode.WRITE
            and (path == Path(entry.resolved_path) or (
                entry.recursive and path.is_relative_to(Path(entry.resolved_path))
            ))
            for entry in self.entries
        )

    def overrides_protection(self, path: Path, access: FileSystemAccessMode) -> bool:
        if any(entry.source == "additional" and entry.access is FileSystemAccessMode.DENY
               and (path == Path(entry.resolved_path) or (entry.recursive and path.is_relative_to(entry.resolved_path)))
               for entry in self.entries):
            return False
        return any(
            entry.access is access
            and (path == Path(entry.resolved_path) or (
                entry.recursive and path.is_relative_to(entry.resolved_path)
            )) for entry in self.protected_overrides
        )


class SandboxType(StrEnum):
    MACOS_SEATBELT = "macos_seatbelt"
    WINDOWS_MXC = "windows_mxc"
    NONE = "none"


def platform_shell_sandbox() -> SandboxType:
    return SandboxType.WINDOWS_MXC if local_files.WINDOWS else SandboxType.MACOS_SEATBELT


class SandboxAttempt(ClosedModel):
    ordinal: int = Field(ge=0, le=1)
    sandbox: SandboxType
    sandbox_requested: bool = Field(alias="sandboxRequested")
    permissions: EffectivePermissionProfile
    sandbox_cwd: StrictStr = Field(alias="sandboxCwd")
    workspace_roots: tuple[StrictStr, ...] = Field(alias="workspaceRoots")
    profile_hash: StrictStr | None = Field(default=None, alias="profileHash")
    escalation_reason: StrictStr | None = Field(
        default=None, alias="escalationReason"
    )


def materialize_effective_profile(
    base: BasePermissionProfile,
    additional: AdditionalPermissionProfile | None = None,
    *, allow_protected: bool = False,
) -> EffectivePermissionProfile:
    # This only prepares a candidate profile. Execution still requires the
    # persisted human decision or an existing Run grant before committing Intent.
    if base.full_access:
        base = base.with_full_access()
        additional = None
    protected = tuple(Path(path) for path in base.protected_metadata_paths)
    protected_write = tuple(Path(path) for path in base.protected_write_paths)
    active_skill_roots = _canonical_active_skill_roots(base.active_skill_roots)
    entries = _materialize_entries(base.entries, "base")
    entries += _materialize_entries(
        tuple(
            FileSystemPermissionEntry(
                path=path,
                access=FileSystemAccessMode.READ,
            )
            for path in active_skill_roots
        ),
        "active_skill",
    )
    if additional is not None:
        for requested in additional.file_system:
            resolved = local_files.canonical_path(requested.path)
            if not allow_protected and requested.access is not FileSystemAccessMode.DENY and any(
                _paths_overlap(resolved, Path(entry.path).resolve(strict=False))
                for entry in base.hard_confidentiality_denies
            ):
                raise ValueError("additional permission targets a hard confidentiality deny")
            if not allow_protected and requested.access is not FileSystemAccessMode.DENY and any(
                _paths_overlap(resolved, path) and not (
                    requested.access is FileSystemAccessMode.WRITE
                    and is_approval_write_exception(resolved, path, base.approval_write_roots)
                ) for path in protected
            ):
                raise ValueError("additional permission targets protected Eidos state")
            if not allow_protected and requested.access is FileSystemAccessMode.WRITE and any(
                _paths_overlap(resolved, path)
                and not is_approval_protected_write_exception(
                    resolved,
                    path,
                    base.approval_write_roots,
                )
                for path in protected_write
            ):
                raise ValueError("additional permission would modify Eidos runtime")
        entries += _materialize_entries(additional.file_system, "additional")
    permanent = _materialize_entries(base.permanent_denies, "permanent_deny")
    hard = _materialize_entries(
        base.hard_confidentiality_denies, "hard_deny"
    )
    if additional is not None:
        hard += tuple(
            entry.model_copy(update={"source": "hard_deny"})
            for entry in entries
            if entry.source == "additional"
            and entry.access is FileSystemAccessMode.DENY
        )
    entries = _deduplicate(entries)
    permanent = _deduplicate(permanent)
    hard = _deduplicate(hard)
    overrides = tuple(entry for entry in entries if entry.source == "additional"
                      and entry.access is not FileSystemAccessMode.DENY) if allow_protected else ()
    payload = {
        "workspaceRoots": base.workspace_roots,
        "entries": [
            entry.model_dump(mode="json", by_alias=True) for entry in entries
        ],
        "permanentDenies": [
            entry.model_dump(mode="json", by_alias=True) for entry in permanent
        ],
        "hardConfidentialityDenies": [
            entry.model_dump(mode="json", by_alias=True) for entry in hard
        ],
        "networkEnabled": (
            additional.network.enabled
            if additional is not None
            and additional.network is not None
            and additional.network.enabled is not None
            else base.network_enabled
        ),
        "runtimeRoots": base.runtime_roots,
        "protectedMetadataPaths": base.protected_metadata_paths,
        "protectedWritePaths": base.protected_write_paths,
        "activeSkillRoots": active_skill_roots,
        "approvalWriteRoots": base.approval_write_roots,
    }
    if base.full_access:
        payload["fullAccess"] = True
    if overrides:
        payload["protectedOverrides"] = [entry.model_dump(mode="json", by_alias=True) for entry in overrides]
    profile_hash = hashlib.sha256(
        json.dumps(
            payload,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    return EffectivePermissionProfile(
        fullAccess=base.full_access,
        workspaceRoots=base.workspace_roots,
        entries=entries,
        permanentDenies=permanent,
        hardConfidentialityDenies=hard,
        networkEnabled=payload["networkEnabled"],
        runtimeRoots=base.runtime_roots,
        protectedMetadataPaths=base.protected_metadata_paths,
        protectedWritePaths=base.protected_write_paths,
        activeSkillRoots=active_skill_roots,
        approvalWriteRoots=base.approval_write_roots,
        profileHash=profile_hash,
        protectedOverrides=overrides,
    )


def unsandboxed_execution_allowed(
    effective_profile: EffectivePermissionProfile,
    *, controlled_file_write: bool = False,
) -> bool:
    # Arbitrary processes cannot enforce permanent write protection without an
    # OS sandbox. The bounded file helper separately validates every target.
    return effective_profile.full_access or (not effective_profile.hard_confidentiality_denies and (
        controlled_file_write or not effective_profile.protected_write_paths
    ))


def is_approval_write_exception(
    path: PurePath, protected: PurePath, roots: tuple[str, ...],
) -> bool:
    """Allow explicit writes only inside configured approval roots."""
    return any(
        (PurePath(root) == protected or PurePath(root).is_relative_to(protected))
        and (path == PurePath(root) or path.is_relative_to(PurePath(root)))
        for root in roots
    )


def is_approval_protected_write_exception(
    path: PurePath, protected: PurePath, roots: tuple[str, ...],
) -> bool:
    """Allow a protected-write root only when that exact root was approved."""
    return protected in (PurePath(root) for root in roots) and (
        path == protected or path.is_relative_to(protected)
    )


def _materialize_entries(
    entries: tuple[FileSystemPermissionEntry, ...],
    source: Literal[
        "base",
        "additional",
        "permanent_deny",
        "hard_deny",
        "protected_write",
        "active_skill",
    ],
) -> tuple[MaterializedFileSystemPermissionEntry, ...]:
    result = []
    for entry in entries:
        if source == "additional":
            # Requests and Run grants are canonical when evaluated. Re-resolving
            # a different location means a link or spelling changed after the
            # decision, so the approved scope no longer describes this path.
            resolved = local_files.canonical_path(entry.path)
            if str(resolved) != entry.path:
                raise ValueError("additional permission path changed after approval")
            result.append(MaterializedFileSystemPermissionEntry(
                requestedPath=entry.path, resolvedPath=str(resolved),
                access=entry.access, recursive=entry.recursive, source=source,
            ))
            continue
        resolved = Path(entry.path).resolve(
            strict=source == "base"
        )
        result.append(
            MaterializedFileSystemPermissionEntry(
                requestedPath=entry.path,
                resolvedPath=str(resolved),
                access=entry.access,
                recursive=entry.recursive,
                source=source,
            )
        )
    return tuple(result)


def _deduplicate(
    entries: tuple[MaterializedFileSystemPermissionEntry, ...],
) -> tuple[MaterializedFileSystemPermissionEntry, ...]:
    unique: dict[tuple[str, FileSystemAccessMode, bool], MaterializedFileSystemPermissionEntry] = {}
    for entry in entries:
        key = (entry.resolved_path, entry.access, entry.recursive)
        if key not in unique or entry.source == "additional":
            unique[key] = entry
    return tuple(
        sorted(
            unique.values(),
            key=lambda entry: (
                os.fsencode(entry.resolved_path),
                entry.access.value,
                entry.recursive,
            ),
        )
    )


def _paths_overlap(left: Path, right: Path) -> bool:
    return left == right or left in right.parents or right in left.parents


def _canonical_active_skill_roots(
    roots: tuple[str, ...],
) -> tuple[str, ...]:
    canonical: set[str] = set()
    for value in roots:
        path = Path(value)
        if not path.is_absolute():
            raise ValueError("active Skill root must be absolute")
        try:
            metadata = path.lstat()
            if (
                not stat.S_ISDIR(metadata.st_mode)
                or local_files.is_link(metadata)
                or not local_files.owned_by_user(path, metadata)
            ):
                raise ValueError("active Skill root is unavailable")
            resolved = path.resolve(strict=True)
        except (OSError, RuntimeError):
            raise ValueError("active Skill root is unavailable") from None
        canonical.add(str(resolved))
    return tuple(sorted(canonical, key=os.fsencode))
