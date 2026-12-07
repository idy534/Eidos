from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
from email import policy
from email.parser import BytesParser

from packaging.specifiers import InvalidSpecifier, SpecifierSet
from packaging.utils import canonicalize_name
from packaging.version import InvalidVersion, Version
from pydantic import ValidationError
from semantic_version import NpmSpec, Version as NpmVersion

from eidos_runtime.infrastructure import local_files
from eidos_runtime.models.runtime_dependencies import (
    RuntimeDependencyBinding,
    RuntimeDependencyDiagnostic,
    RuntimeDependencyExecutable,
    RuntimeDependencyExecutablePath,
    RuntimeDependencyInventoryFile,
    RuntimeDependencyManifest,
    RuntimeDependencyNodePackage,
    RuntimeDependencyPackageRoot,
    RuntimeDependencyPythonPackage,
    RuntimeDependencySnapshot,
    RuntimeDependencyVerifiedFile,
)
from eidos_runtime.models.skill_runtime import (
    ExecutableRequirement,
    NodePackageRequirement,
    PythonPackageRequirement,
    RuntimeRequirements,
)


MAX_MANIFEST_BYTES = 8 * 1024 * 1024
MAX_MANIFEST_FILES = 32 * 1024
MAX_RUNTIME_FILE_BYTES = 512 * 1024 * 1024
MAX_RUNTIME_PATH_CHARS = 1024
MAX_PACKAGE_METADATA_BYTES = 2 * 1024 * 1024


class RuntimeDependencyCatalogError(ValueError):
    """A bundled dependency catalog is not valid for its declared bundle."""

    def __init__(self, code: str, detail: str) -> None:
        self.code = code
        super().__init__(f"{code}: {detail}")


class RuntimeDependencyVerificationError(RuntimeDependencyCatalogError):
    """A previously resolved binding is no longer safe to launch."""


RuntimeDependencyError = RuntimeDependencyCatalogError


class RuntimeDependencyCatalog:
    """Resolve build-declared dependencies and validate Runtime launch paths."""

    def __init__(
        self,
        *,
        manifest_path: Path,
        bundle_root: Path,
        manifest: RuntimeDependencyManifest,
        manifest_bytes: bytes,
        manifest_sha256: str,
    ) -> None:
        self._manifest_path = manifest_path
        self._bundle_root = bundle_root
        self._manifest = manifest
        self._manifest_bytes = manifest_bytes
        self._manifest_sha256 = manifest_sha256
        self._snapshot = self._build_snapshot()

    @classmethod
    def from_manifest(cls, manifest_path: Path) -> RuntimeDependencyCatalog:
        """Load one rooted JSON manifest and fail only this catalog on error."""

        try:
            path = Path(manifest_path)
            if local_files.WINDOWS:
                _verify_directory(path.parent, "bundle_root")
                _verify_regular_file(path, "manifest")
            bundle_root = path.parent.resolve(strict=True)
            canonical_manifest_path = path.resolve(strict=True)
            _verify_directory(bundle_root, "bundle_root")
            if not _is_contained(canonical_manifest_path, bundle_root):
                raise RuntimeDependencyCatalogError(
                    "manifest_outside_bundle", "manifest target escapes bundle root"
                )
            _verify_regular_file(canonical_manifest_path, "manifest")
            manifest_bytes = _read_bounded_file(
                canonical_manifest_path,
                MAX_MANIFEST_BYTES,
                "manifest",
            )
            parsed = json.loads(
                manifest_bytes.decode("utf-8"),
                object_pairs_hook=_reject_duplicate_keys,
            )
            if not isinstance(parsed, dict):
                raise RuntimeDependencyCatalogError(
                    "manifest_invalid", "manifest root must be an object"
                )
            manifest = RuntimeDependencyManifest.model_validate_json(manifest_bytes)
            manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
        except RuntimeDependencyCatalogError:
            raise
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValidationError) as error:
            raise RuntimeDependencyCatalogError(
                "manifest_invalid", str(error)
            ) from None
        return cls(
            manifest_path=canonical_manifest_path,
            bundle_root=bundle_root,
            manifest=manifest,
            manifest_bytes=manifest_bytes,
            manifest_sha256=manifest_sha256,
        )

    def snapshot(self) -> RuntimeDependencySnapshot:
        """Return the immutable catalog declaration captured at creation."""

        return self._snapshot

    def resolve(
        self,
        requirements: RuntimeRequirements | None,
        *,
        context_id: str = "",
    ) -> RuntimeDependencyBinding:
        """Resolve declarations against this immutable snapshot in declaration order."""

        _verify_context_id(context_id)
        return self._resolve_with_snapshot(requirements, context_id, self._snapshot)

    def verify_binding(self, binding: RuntimeDependencyBinding) -> None:
        """Re-verify a ready binding immediately before an executable launch."""

        if not isinstance(binding, RuntimeDependencyBinding):
            raise RuntimeDependencyVerificationError(
                "binding_invalid", "binding must be a RuntimeDependencyBinding"
            )
        if not binding.ready:
            raise RuntimeDependencyVerificationError(
                "binding_not_ready", "binding contains missing or incompatible requirements"
            )
        if binding.snapshot_sha256 != self._snapshot.snapshot_sha256:
            raise RuntimeDependencyVerificationError(
                "binding_snapshot_mismatch", "binding is from another catalog snapshot"
            )
        try:
            current_snapshot = self._build_snapshot(reverify=True)
        except RuntimeDependencyCatalogError as error:
            raise RuntimeDependencyVerificationError(
                "binding_verification_failed", str(error)
            ) from None
        if current_snapshot.snapshot_sha256 != binding.snapshot_sha256:
            raise RuntimeDependencyVerificationError(
                "binding_snapshot_changed", "bundle contents changed after resolution"
            )
        current_binding = self._resolve_with_snapshot(
            binding.requirements,
            binding.context_id,
            current_snapshot,
        )
        if current_binding != binding:
            raise RuntimeDependencyVerificationError(
                "binding_changed", "binding declarations or resolved paths changed"
            )

    def _build_snapshot(self, *, reverify: bool = False) -> RuntimeDependencySnapshot:
        if reverify:
            try:
                current_manifest_bytes = _read_bounded_file(
                    self._manifest_path,
                    MAX_MANIFEST_BYTES,
                    "manifest",
                )
            except RuntimeDependencyCatalogError:
                raise
            current_manifest_sha256 = hashlib.sha256(current_manifest_bytes).hexdigest()
            if current_manifest_sha256 != self._manifest_sha256:
                raise RuntimeDependencyCatalogError(
                    "manifest_changed", "manifest bytes changed after catalog creation"
                )
        _verify_directory(self._bundle_root, "bundle_root")
        _validate_manifest_versions(self._manifest)
        inventory, canonical_inventory = self._declared_inventory()
        inventory_by_relative = {
            entry.path: entry for entry in self._manifest.files
        }
        executable_paths = self._verify_executables(inventory_by_relative)
        python_paths = _verify_roots(
            self._bundle_root,
            self._manifest.python_path,
            "pythonPath",
        )
        native_bin_paths = _verify_roots(
            self._bundle_root,
            self._manifest.native_bin_paths,
            "nativeBinPaths",
        )
        node_modules = None
        if self._manifest.node_modules is not None:
            node_modules = _resolve_declared_path(
                self._bundle_root,
                self._manifest.node_modules,
                "nodeModules",
            )
            _verify_directory(node_modules, "nodeModules")
        node_loader = None
        if self._manifest.node_loader is not None:
            node_loader = _resolve_declared_path(
                self._bundle_root,
                self._manifest.node_loader,
                "nodeLoader",
            )
            _verify_expected_file(
                node_loader,
                inventory_by_relative.get(self._manifest.node_loader),
                "nodeLoader",
            )
        python_package_roots = self._verify_python_packages(
            python_paths,
            canonical_inventory,
        )
        node_package_roots = self._verify_node_packages(
            node_modules,
            canonical_inventory,
        )
        runtime_roots = (str(self._bundle_root),)
        snapshot_without_hash = RuntimeDependencySnapshot(
            manifest_path=str(self._manifest_path),
            bundle_root=str(self._bundle_root),
            manifest_sha256=self._manifest_sha256,
            bundle_id=self._manifest.bundle_id,
            bundle_version=self._manifest.bundle_version,
            target=self._manifest.target,
            snapshot_sha256="0" * 64,
            executables=executable_paths,
            python_path=tuple(str(path) for path in python_paths),
            python_package_roots=python_package_roots,
            node_modules=None if node_modules is None else str(node_modules),
            node_loader=None if node_loader is None else str(node_loader),
            node_package_roots=node_package_roots,
            native_bin_paths=tuple(str(path) for path in native_bin_paths),
            files=inventory,
            runtime_roots=runtime_roots,
            protected_write_paths=runtime_roots,
        )
        snapshot_hash = _snapshot_hash(snapshot_without_hash)
        return snapshot_without_hash.model_copy(update={"snapshot_sha256": snapshot_hash})

    def _declared_inventory(
        self,
    ) -> tuple[tuple[RuntimeDependencyVerifiedFile, ...], dict[Path, RuntimeDependencyInventoryFile]]:
        if local_files.WINDOWS:
            return self._declared_inventory_windows()
        # Build/release verifies bytes. Runtime normalizes aliases once per
        # directory to preserve snapshot IDs and indexes declarations once.
        parents: dict[Path, Path] = {}
        declared: list[RuntimeDependencyVerifiedFile] = []
        canonical: dict[Path, RuntimeDependencyInventoryFile] = {}
        for entry in self._manifest.files:
            lexical = self._bundle_root.joinpath(*entry.path.split("/"))
            parent = parents.get(lexical.parent)
            if parent is None:
                parent = lexical.parent.resolve(strict=False)
                parents[lexical.parent] = parent
            path = parent / lexical.name
            if path.is_symlink():
                path = path.resolve(strict=False)
            if not _is_contained(path, self._bundle_root):
                raise RuntimeDependencyCatalogError("path_outside_bundle", "inventory alias escapes bundle root")
            if path in canonical:
                raise RuntimeDependencyCatalogError("inventory_duplicate_target", "inventory aliases share a target")
            declared.append(RuntimeDependencyVerifiedFile(path=str(path), sha256=entry.sha256))
            canonical[path] = entry
        return tuple(sorted(declared, key=lambda value: value.path.encode("utf-8"))), canonical

    def _declared_inventory_windows(
        self,
    ) -> tuple[tuple[RuntimeDependencyVerifiedFile, ...], dict[Path, RuntimeDependencyInventoryFile]]:
        # Batch directory inspection with os.scandir (one kernel directory scan
        # per unique parent instead of one Win32 stat per declared file).
        bundle_root = self._bundle_root
        resolved_dirs: dict[str, tuple[Path, str]] = {"": (bundle_root, str(bundle_root))}
        # Cache only subdirectories (for on-disk casing + link detection) and
        # symlink/junction entries (for alias normalization). Ordinary regular
        # files need no per-entry dict allocation.
        scanned_dirs: dict[Path, tuple[dict[str, tuple[str, bool]], dict[str, str]] | None] = {}

        def scan_dir(directory: Path) -> tuple[dict[str, tuple[str, bool]], dict[str, str]] | None:
            if directory in scanned_dirs:
                return scanned_dirs[directory]
            try:
                dirs: dict[str, tuple[str, bool]] = {}
                links: dict[str, str] = {}
                with os.scandir(directory) as scanner:
                    for item in scanner:
                        is_link = item.is_symlink() or item.is_junction()
                        if is_link:
                            key = item.name.casefold()
                            links[key] = item.name
                            dirs[key] = (item.name, True)
                        elif item.is_dir(follow_symlinks=False):
                            dirs[item.name.casefold()] = (item.name, False)
                entries: tuple[dict[str, tuple[str, bool]], dict[str, str]] | None = (dirs, links)
            except OSError:
                entries = None
            scanned_dirs[directory] = entries
            return entries

        def resolve_rel_dir(relative_dir: str) -> tuple[Path, str]:
            cached = resolved_dirs.get(relative_dir)
            if cached is not None:
                return cached
            parent_rel, _, name = relative_dir.rpartition("/")
            parent_path, _ = resolve_rel_dir(parent_rel)
            entries = scan_dir(parent_path)
            info = entries[0].get(name.casefold()) if entries is not None else None
            if info is not None:
                actual_name, is_link = info
                candidate = parent_path / actual_name
                if is_link:
                    resolved = candidate.resolve(strict=False)
                    if not _is_contained(resolved, bundle_root):
                        raise RuntimeDependencyCatalogError(
                            "path_outside_bundle", "inventory alias escapes bundle root"
                        )
                else:
                    resolved = candidate
            else:
                resolved = parent_path / name
            result = (resolved, str(resolved))
            resolved_dirs[relative_dir] = result
            return result

        declared: list[RuntimeDependencyVerifiedFile] = []
        canonical: dict[Path, RuntimeDependencyInventoryFile] = {}
        for entry in self._manifest.files:
            rel_dir, _, name = entry.path.rpartition("/")
            parent, parent_text = resolve_rel_dir(rel_dir)
            entries = scan_dir(parent)
            link_name = entries[1].get(name.casefold()) if entries is not None and entries[1] else None
            if link_name is not None:
                path = (parent / link_name).resolve(strict=False)
                if not _is_contained(path, bundle_root):
                    raise RuntimeDependencyCatalogError(
                        "path_outside_bundle", "inventory alias escapes bundle root"
                    )
                path_text = str(path)
            else:
                path_text = f"{parent_text}\\{name}"
                path = Path(path_text)
            if path in canonical:
                raise RuntimeDependencyCatalogError(
                    "inventory_duplicate_target", "inventory aliases share a target"
                )
            if len(path_text) > MAX_RUNTIME_PATH_CHARS:
                raise RuntimeDependencyCatalogError("path_invalid", "inventory path is too long")
            declared.append(
                RuntimeDependencyVerifiedFile.model_construct(path=path_text, sha256=entry.sha256)
            )
            canonical[path] = entry
        return tuple(sorted(declared, key=lambda value: value.path.encode("utf-8"))), canonical

    def _verify_executables(
        self,
        inventory: dict[str, RuntimeDependencyInventoryFile],
    ) -> tuple[RuntimeDependencyExecutablePath, ...]:
        verified: list[RuntimeDependencyExecutablePath] = []
        for entry in self._manifest.executables:
            inventory_entry = inventory.get(entry.path)
            if inventory_entry is None:
                raise RuntimeDependencyCatalogError(
                    "executable_not_in_inventory",
                    f"executable {entry.name!r} is not in files inventory",
                )
            if inventory_entry.sha256 != entry.sha256:
                raise RuntimeDependencyCatalogError(
                    "executable_hash_mismatch",
                    f"executable {entry.name!r} disagrees with files inventory",
                )
            path = _resolve_declared_path(self._bundle_root, entry.path, "executable")
            _verify_expected_file(
                path, entry, f"executable:{entry.name}", executable=True,
            )
            verified.append(
                RuntimeDependencyExecutablePath(
                    name=entry.name,
                    path=str(path),
                    version=entry.version,
                    sha256=entry.sha256,
                )
            )
        return tuple(verified)

    def _verify_python_packages(
        self,
        python_paths: tuple[Path, ...],
        inventory: dict[Path, RuntimeDependencyInventoryFile],
    ) -> tuple[RuntimeDependencyPackageRoot, ...]:
        if not self._manifest.python_packages:
            return ()
        versions_by_name = _index_python_distribution_metadata(python_paths, inventory)
        roots: list[RuntimeDependencyPackageRoot] = []
        for package in self._manifest.python_packages:
            relative_import = package.import_name.replace(".", "/")
            candidates: list[Path] = []
            for python_path in python_paths:
                for candidate in (
                    python_path / relative_import,
                    python_path / f"{relative_import}.py",
                ):
                    try:
                        resolved = _resolve_path_candidate(
                            self._bundle_root,
                            candidate,
                            f"pythonPackage:{package.name}",
                        )
                    except RuntimeDependencyCatalogError as error:
                        if error.code == "path_missing":
                            continue
                        raise
                    if resolved not in candidates:
                        candidates.append(resolved)
            if len(candidates) != 1:
                reason = "not found" if not candidates else "ambiguous roots"
                raise RuntimeDependencyCatalogError(
                    "python_package_root_invalid",
                    f"Python package {package.name!r} has {reason}",
                )
            root = candidates[0]
            if root.is_dir():
                _verify_directory(root, f"pythonPackage:{package.name}")
            else:
                _verify_expected_file(
                    root,
                    _inventory_entry_for_canonical_path(
                        self._bundle_root, root, inventory
                    ),
                    f"pythonPackage:{package.name}",
                    )
            _verify_python_distribution_metadata(package, versions_by_name)
            roots.append(
                RuntimeDependencyPackageRoot(
                    type="python-package",
                    name=package.name,
                    import_name=package.import_name,
                    version=package.version,
                    path=str(root),
                )
            )
        return tuple(roots)

    def _verify_node_packages(
        self,
        node_modules: Path | None,
        inventory: dict[Path, RuntimeDependencyInventoryFile],
    ) -> tuple[RuntimeDependencyPackageRoot, ...]:
        if self._manifest.node_packages and node_modules is None:
            raise RuntimeDependencyCatalogError(
                "node_modules_missing", "nodePackages require nodeModules"
            )
        if node_modules is None:
            return ()
        roots: list[RuntimeDependencyPackageRoot] = []
        node_modules_relative = self._manifest.node_modules
        if node_modules_relative is None:
            raise RuntimeDependencyCatalogError(
                "node_modules_missing", "nodeModules is required for package roots"
            )
        for package in self._manifest.node_packages:
            package_relative = f"{node_modules_relative}/{package.name}"
            root = _resolve_declared_path(
                self._bundle_root,
                package_relative,
                f"nodePackage:{package.name}",
            )
            _verify_directory(root, f"nodePackage:{package.name}")
            package_json = _resolve_path_candidate(
                self._bundle_root,
                root / "package.json",
                f"nodePackage:{package.name}:package.json",
            )
            _verify_expected_file(
                package_json,
                _inventory_entry_for_canonical_path(
                    self._bundle_root,
                    package_json,
                    inventory,
                ),
                f"nodePackage:{package.name}:package.json",
            )
            _verify_node_package_json(package_json, package)
            roots.append(
                RuntimeDependencyPackageRoot(
                    type="node-package",
                    name=package.name,
                    version=package.version,
                    path=str(root),
                )
            )
        return tuple(roots)

    def _resolve_with_snapshot(
        self,
        requirements: RuntimeRequirements | None,
        context_id: str,
        snapshot: RuntimeDependencySnapshot,
    ) -> RuntimeDependencyBinding:
        requirement_sha256 = _requirements_hash(requirements)
        diagnostics: list[RuntimeDependencyDiagnostic] = []
        if requirements is not None:
            for index, requirement in enumerate(requirements.dependencies):
                if isinstance(requirement, PythonPackageRequirement):
                    diagnostics.append(
                        _resolve_python_requirement(
                            index, requirement, snapshot.python_package_roots
                        )
                    )
                elif isinstance(requirement, NodePackageRequirement):
                    diagnostics.append(
                        _resolve_node_requirement(
                            index,
                            requirement,
                            snapshot.node_package_roots,
                            snapshot.executables,
                            snapshot.node_loader,
                        )
                    )
                elif isinstance(requirement, ExecutableRequirement):
                    diagnostics.append(
                        _resolve_executable_requirement(
                            index, requirement, snapshot.executables
                        )
                    )
                else:
                    raise RuntimeDependencyCatalogError(
                        "requirement_invalid", "unknown RuntimeRequirements variant"
                    )
        ready = all(
            not diagnostic.required or diagnostic.status == "ready"
            for diagnostic in diagnostics
        )
        binding_id = _binding_hash(snapshot.snapshot_sha256, requirement_sha256, context_id)
        return RuntimeDependencyBinding(
            binding_id=binding_id,
            context_id=context_id,
            requirement_sha256=requirement_sha256,
            snapshot_sha256=snapshot.snapshot_sha256,
            requirements=requirements,
            ready=ready,
            diagnostics=tuple(diagnostics),
            executables=snapshot.executables,
            python_path=snapshot.python_path,
            python_package_roots=snapshot.python_package_roots,
            node_modules=snapshot.node_modules,
            node_loader=snapshot.node_loader,
            node_package_roots=snapshot.node_package_roots,
            native_bin_paths=snapshot.native_bin_paths,
            files=snapshot.files,
            runtime_roots=snapshot.runtime_roots,
            protected_write_paths=snapshot.protected_write_paths,
        )


def _index_python_distribution_metadata(
    python_paths: tuple[Path, ...],
    inventory: dict[Path, RuntimeDependencyInventoryFile],
) -> dict[str, list[Version]]:
    versions_by_name: dict[str, list[Version]] = {}
    if local_files.WINDOWS:
        from eidos_runtime.infrastructure import windows_files

        by_root: dict[Path, list[tuple[Path, RuntimeDependencyInventoryFile]]] = {}
        for path, entry in inventory.items():
            if (
                path.name == "METADATA"
                and path.parent.name.endswith(".dist-info")
                and path.parent.parent in python_paths
            ):
                by_root.setdefault(path.parent.parent, []).append((path, entry))
        for python_path, items in by_root.items():
            with windows_files.pinned_directory(python_path):
                for path, entry in items:
                    name, version = _read_python_metadata(path, f"pythonMetadata:{entry.path}")
                    versions_by_name.setdefault(name, []).append(version)
        return versions_by_name
    for path, entry in inventory.items():
        if (
            path.name == "METADATA"
            and path.parent.name.endswith(".dist-info")
            and path.parent.parent in python_paths
        ):
            name, version = _read_python_metadata(path, f"pythonMetadata:{entry.path}")
            versions_by_name.setdefault(name, []).append(version)
    return versions_by_name


def _verify_python_distribution_metadata(
    package: RuntimeDependencyPythonPackage,
    versions_by_name: dict[str, list[Version]],
) -> None:
    if not versions_by_name:
        raise RuntimeDependencyCatalogError(
            "python_metadata_missing",
            f"Python package {package.name!r} has no dist-info METADATA",
        )

    matching = versions_by_name.get(canonicalize_name(package.name), [])
    if not matching:
        raise RuntimeDependencyCatalogError(
            "python_metadata_mismatch",
            f"Python package {package.name!r} is absent from dist-info METADATA",
        )
    if len(matching) != 1:
        raise RuntimeDependencyCatalogError(
            "python_metadata_ambiguous",
            f"Python package {package.name!r} has multiple matching METADATA files",
        )

    if matching[0] != Version(package.version):
        raise RuntimeDependencyCatalogError(
            "python_metadata_mismatch",
            f"Python package {package.name!r} METADATA version disagrees with manifest",
        )


def _read_python_metadata(path: Path, label: str) -> tuple[str, Version]:
    content = _read_bounded_file(
        path,
        MAX_PACKAGE_METADATA_BYTES,
        label,
    )
    try:
        message = BytesParser(policy=policy.default).parsebytes(
            content,
            headersonly=True,
        )
    except (UnicodeError, ValueError) as error:
        raise RuntimeDependencyCatalogError(
            "python_metadata_invalid",
            f"Python METADATA cannot be parsed: {error}",
        ) from None
    if message.defects:
        raise RuntimeDependencyCatalogError(
            "python_metadata_invalid",
            "Python METADATA contains malformed headers",
        )
    names = [str(value).strip() for value in message.get_all("Name", [])]
    versions = [str(value).strip() for value in message.get_all("Version", [])]
    if len(names) != 1 or not names[0]:
        raise RuntimeDependencyCatalogError(
            "python_metadata_invalid",
            "Python METADATA must contain one non-empty Name header",
        )
    if len(versions) != 1 or not versions[0]:
        raise RuntimeDependencyCatalogError(
            "python_metadata_invalid",
            "Python METADATA must contain one non-empty Version header",
        )
    try:
        return canonicalize_name(names[0]), Version(versions[0])
    except (InvalidVersion, ValueError) as error:
        raise RuntimeDependencyCatalogError(
            "python_metadata_invalid",
            f"Python METADATA has invalid package identity: {error}",
        ) from None


def _verify_node_package_json(
    path: Path,
    package: RuntimeDependencyNodePackage,
) -> None:
    content = _read_bounded_file(
        path,
        MAX_PACKAGE_METADATA_BYTES,
        f"nodePackage:{package.name}:package.json",
    )
    try:
        payload = json.loads(
            content.decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
        )
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_invalid",
            f"Node package.json cannot be parsed: {error}",
        ) from None
    if not isinstance(payload, dict):
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_invalid",
            "Node package.json must contain an object",
        )
    package_name = payload.get("name")
    package_version = payload.get("version")
    if not isinstance(package_name, str) or package_name != package.name:
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_mismatch",
            f"Node package {package.name!r} package.json name disagrees with manifest",
        )
    if not isinstance(package_version, str) or not package_version:
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_invalid",
            f"Node package {package.name!r} package.json has no version",
        )
    try:
        expected_version = NpmVersion(package.version)
        actual_version = NpmVersion(package_version)
    except ValueError as error:
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_invalid",
            f"Node package {package.name!r} has an invalid version: {error}",
        ) from None
    if actual_version != expected_version:
        raise RuntimeDependencyCatalogError(
            "node_package_metadata_mismatch",
            f"Node package {package.name!r} package.json version disagrees with manifest",
        )


def _reject_duplicate_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise RuntimeDependencyCatalogError(
                "manifest_duplicate_key", f"duplicate JSON key {key!r}"
            )
        result[key] = value
    return result


def _verify_context_id(context_id: str) -> None:
    if not isinstance(context_id, str):
        raise RuntimeDependencyCatalogError(
            "context_id_invalid", "context_id must be a string"
        )
    if len(context_id) > 512 or "\x00" in context_id:
        raise RuntimeDependencyCatalogError(
            "context_id_invalid", "context_id is not bounded"
        )


def _sha256_json(value: object) -> str:
    encoded = json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _requirements_hash(requirements: RuntimeRequirements | None) -> str:
    if requirements is None:
        return _sha256_json({"schemaVersion": 1, "dependencies": []})
    return _sha256_json(
        requirements.model_dump(mode="json", by_alias=True, exclude_none=True)
    )


def _snapshot_hash(snapshot: RuntimeDependencySnapshot) -> str:
    payload = snapshot.model_dump(mode="json", by_alias=True, exclude_none=True)
    payload.pop("snapshotSha256", None)
    return _sha256_json(payload)


def _binding_hash(snapshot_sha256: str, requirement_sha256: str, context_id: str) -> str:
    return _sha256_json(
        {
            "schemaVersion": 1,
            "snapshotSha256": snapshot_sha256,
            "requirementSha256": requirement_sha256,
            "contextId": context_id,
        }
    )


def _validate_manifest_versions(manifest: RuntimeDependencyManifest) -> None:
    try:
        Version(manifest.bundle_version)
        for executable in manifest.executables:
            Version(executable.version)
        for package in manifest.python_packages:
            Version(package.version)
        for package in manifest.node_packages:
            NpmVersion(package.version)
    except (InvalidVersion, ValueError) as error:
        raise RuntimeDependencyCatalogError(
            "manifest_version_invalid", str(error)
        ) from None


def _resolve_python_requirement(
    index: int,
    requirement: PythonPackageRequirement,
    packages: tuple[RuntimeDependencyPackageRoot, ...],
) -> RuntimeDependencyDiagnostic:
    matched = next(
        (
            value
            for value in packages
            if canonicalize_name(value.name) == canonicalize_name(requirement.name)
        ),
        None,
    )
    if matched is None:
        return _diagnostic(
            index,
            requirement.kind,
            requirement.name,
            requirement.version,
            requirement.required,
            "missing",
            "package_not_declared",
        )
    if matched.import_name != requirement.import_name:
        return _diagnostic(
            index,
            requirement.kind,
            requirement.name,
            requirement.version,
            requirement.required,
            "incompatible",
            "import_name_mismatch",
            matched.version,
            matched.path,
        )
    matches, reason = _python_version_matches(requirement.version, matched.version)
    return _diagnostic(
        index,
        requirement.kind,
        requirement.name,
        requirement.version,
        requirement.required,
        "ready" if matches else "incompatible",
        "ready" if matches else reason,
        matched.version,
        matched.path,
    )


def _resolve_node_requirement(
    index: int,
    requirement: NodePackageRequirement,
    packages: tuple[RuntimeDependencyPackageRoot, ...],
    executables: tuple[RuntimeDependencyExecutablePath, ...],
    node_loader: str | None,
) -> RuntimeDependencyDiagnostic:
    matched = next(
        (value for value in packages if value.name == requirement.name),
        None,
    )
    if matched is None:
        return _diagnostic(
            index,
            requirement.kind,
            requirement.name,
            requirement.version,
            requirement.required,
            "missing",
            "package_not_declared",
        )
    if node_loader is None or not any(value.name == "node" for value in executables):
        return _diagnostic(
            index,
            requirement.kind,
            requirement.name,
            requirement.version,
            requirement.required,
            "incompatible",
            "node_runtime_unavailable",
            matched.version,
            matched.path,
        )
    matches, reason = _node_version_matches(requirement.version, matched.version)
    return _diagnostic(
        index,
        requirement.kind,
        requirement.name,
        requirement.version,
        requirement.required,
        "ready" if matches else "incompatible",
        "ready" if matches else reason,
        matched.version,
        matched.path,
    )


def _resolve_executable_requirement(
    index: int,
    requirement: ExecutableRequirement,
    executables: tuple[RuntimeDependencyExecutablePath, ...],
) -> RuntimeDependencyDiagnostic:
    matched = next(
        (value for value in executables if value.name == requirement.name),
        None,
    )
    if matched is None:
        return _diagnostic(
            index,
            requirement.kind,
            requirement.name,
            requirement.version,
            requirement.required,
            "missing",
            "executable_not_declared",
        )
    matches, reason = _python_version_matches(requirement.version, matched.version)
    return _diagnostic(
        index,
        requirement.kind,
        requirement.name,
        requirement.version,
        requirement.required,
        "ready" if matches else "incompatible",
        "ready" if matches else reason,
        matched.version,
        matched.path,
    )


def _diagnostic(
    index: int,
    requirement_type: str,
    name: str,
    requested_version: str,
    required: bool,
    status: str,
    reason: str,
    available_version: str | None = None,
    resolved_path: str | None = None,
) -> RuntimeDependencyDiagnostic:
    return RuntimeDependencyDiagnostic(
        index=index,
        requirement_type=requirement_type,
        name=name,
        requested_version=requested_version,
        required=required,
        status=status,
        reason=reason,
        available_version=available_version,
        resolved_path=resolved_path,
    )


def _python_version_matches(requested: str, available: str) -> tuple[bool, str]:
    try:
        available_version = Version(available)
        try:
            specifier = SpecifierSet(requested)
        except InvalidSpecifier:
            specifier = SpecifierSet(f"=={Version(requested)}")
    except (InvalidSpecifier, InvalidVersion) as error:
        return False, f"invalid_python_version_specifier:{error}"
    return available_version in specifier, "version_incompatible"


def _node_version_matches(requested: str, available: str) -> tuple[bool, str]:
    try:
        available_version = NpmVersion(available)
        try:
            specifier = NpmSpec(requested)
        except ValueError:
            specifier = NpmSpec(f"={NpmVersion(requested)}")
    except ValueError as error:
        return False, f"invalid_node_version_specifier:{error}"
    return specifier.match(available_version), "version_incompatible"


def _is_contained(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _resolve_declared_path(root: Path, relative: str, label: str) -> Path:
    if len(relative) > MAX_RUNTIME_PATH_CHARS:
        raise RuntimeDependencyCatalogError(
            "path_invalid", f"{label} path is too long"
        )
    lexical = root.joinpath(*relative.split("/"))
    return _resolve_path_candidate(root, lexical, label)


def _resolve_path_candidate(root: Path, candidate: Path, label: str) -> Path:
    if not _is_contained(candidate, root):
        raise RuntimeDependencyCatalogError("path_outside_bundle", f"{label} path escapes bundle root")
    try:
        current = candidate
        while current != root:
            metadata = current.lstat()
            if local_files.is_link(metadata):
                if local_files.WINDOWS:
                    raise RuntimeDependencyCatalogError("path_invalid", f"{label} contains a reparse point")
                _verify_owner(current, metadata, f"{label} symlink")
                target = current.resolve(strict=True)
                if not _is_contained(target, root):
                    raise RuntimeDependencyCatalogError(
                        "path_symlink_escape", f"{label} symlink escapes bundle root"
                    )
            current = current.parent
        resolved = candidate.resolve(strict=True)
    except RuntimeDependencyCatalogError:
        raise
    except FileNotFoundError:
        raise RuntimeDependencyCatalogError(
            "path_missing", f"{label} path does not exist"
        ) from None
    except OSError as error:
        raise RuntimeDependencyCatalogError(
            "path_invalid", f"{label} path cannot be resolved: {error}"
        ) from None
    if not _is_contained(resolved, root):
        raise RuntimeDependencyCatalogError(
            "path_outside_bundle", f"{label} path escapes bundle root"
        )
    return resolved


def _verify_owner(path: Path, metadata: os.stat_result, label: str) -> None:
    trusted = local_files.trusted_asset(path, metadata) if local_files.WINDOWS else metadata.st_uid in {0, os.getuid()}
    if not trusted:
        raise RuntimeDependencyCatalogError(
            "owner_invalid", f"{label} is not owned by root or the current user"
        )


def _verify_directory(path: Path, label: str) -> None:
    try:
        metadata = path.stat()
    except OSError as error:
        raise RuntimeDependencyCatalogError(
            "directory_invalid", f"{label} cannot be read: {error}"
        ) from None
    if not stat.S_ISDIR(metadata.st_mode):
        raise RuntimeDependencyCatalogError(
            "directory_invalid", f"{label} is not a directory"
        )
    _verify_owner(path, metadata, label)


def _verify_regular_file(path: Path, label: str) -> os.stat_result:
    try:
        metadata = path.stat()
    except OSError as error:
        raise RuntimeDependencyCatalogError(
            "file_invalid", f"{label} cannot be read: {error}"
        ) from None
    if not stat.S_ISREG(metadata.st_mode):
        raise RuntimeDependencyCatalogError(
            "file_type_invalid", f"{label} is not a regular file"
        )
    _verify_owner(path, metadata, label)
    if metadata.st_nlink > 1:
        raise RuntimeDependencyCatalogError(
            "file_type_invalid", f"{label} is a hard link"
        )
    if metadata.st_size > MAX_RUNTIME_FILE_BYTES:
        raise RuntimeDependencyCatalogError(
            "file_too_large", f"{label} exceeds the bounded file size"
        )
    return metadata


def _read_bounded_file(path: Path, limit: int, label: str) -> bytes:
    if local_files.WINDOWS:
        from eidos_runtime.infrastructure import windows_files

        try:
            descriptor = local_files.open_file(path)
        except OSError as error:
            raise RuntimeDependencyCatalogError(
                "file_invalid", f"{label} cannot be read: {error}"
            ) from None
        try:
            with os.fdopen(descriptor, "rb") as stream:
                metadata = os.fstat(stream.fileno())
                if not stat.S_ISREG(metadata.st_mode):
                    raise RuntimeDependencyCatalogError(
                        "file_type_invalid", f"{label} is not a regular file"
                    )
                if not windows_files.owner_matches(stream.fileno(), asset=True):
                    raise RuntimeDependencyCatalogError(
                        "owner_invalid", f"{label} is not owned by root or the current user"
                    )
                if metadata.st_nlink > 1:
                    raise RuntimeDependencyCatalogError(
                        "file_type_invalid", f"{label} is a hard link"
                    )
                if metadata.st_size > MAX_RUNTIME_FILE_BYTES:
                    raise RuntimeDependencyCatalogError(
                        "file_too_large", f"{label} exceeds the bounded file size"
                    )
                if metadata.st_size > limit:
                    raise RuntimeDependencyCatalogError(
                        "file_too_large", f"{label} exceeds the bounded manifest size"
                    )
                content = stream.read(limit + 1)
        except RuntimeDependencyCatalogError:
            raise
        except OSError as error:
            raise RuntimeDependencyCatalogError(
                "file_unreadable", f"{label} cannot be read: {error}"
            ) from None
        if len(content) > limit:
            raise RuntimeDependencyCatalogError(
                "file_too_large", f"{label} exceeds the bounded manifest size"
            )
        return content

    metadata = _verify_regular_file(path, label)
    if metadata.st_size > limit:
        raise RuntimeDependencyCatalogError(
            "file_too_large", f"{label} exceeds the bounded manifest size"
        )
    try:
        with os.fdopen(local_files.open_file(path), "rb") as stream:
            content = stream.read(limit + 1)
    except OSError as error:
        raise RuntimeDependencyCatalogError(
            "file_unreadable", f"{label} cannot be read: {error}"
        ) from None
    if len(content) > limit:
        raise RuntimeDependencyCatalogError(
            "file_too_large", f"{label} exceeds the bounded manifest size"
        )
    return content


def _verify_expected_file(
    path: Path,
    expected: RuntimeDependencyExecutable
    | RuntimeDependencyInventoryFile
    | None,
    label: str,
    *,
    executable: bool = False,
) -> None:
    if expected is None:
        raise RuntimeDependencyCatalogError(
            "file_not_in_inventory", f"{label} is not in files inventory"
        )
    metadata = _verify_regular_file(path, label)
    can_execute = path.suffix.lower() == ".exe" if local_files.WINDOWS else bool(metadata.st_mode & 0o111)
    if executable and not can_execute:
        raise RuntimeDependencyCatalogError(
            "executable_invalid", f"{label} is not executable"
        )


def _verify_roots(root: Path, relative_paths: tuple[str, ...], label: str) -> tuple[Path, ...]:
    roots: list[Path] = []
    for relative in relative_paths:
        resolved = _resolve_declared_path(root, relative, label)
        _verify_directory(resolved, f"{label}:{relative}")
        if resolved in roots:
            raise RuntimeDependencyCatalogError(
                "root_duplicate", f"{label} contains duplicate roots"
            )
        roots.append(resolved)
    return tuple(roots)


def _inventory_entry_for_canonical_path(
    bundle_root: Path,
    path: Path,
    inventory: dict[Path, RuntimeDependencyInventoryFile],
) -> RuntimeDependencyInventoryFile:
    entry = inventory.get(path)
    if entry is None:
        raise RuntimeDependencyCatalogError(
            "file_not_in_inventory", f"{path.relative_to(bundle_root)} is not in files inventory",
        )
    return entry


__all__ = [
    "MAX_MANIFEST_BYTES",
    "MAX_MANIFEST_FILES",
    "MAX_RUNTIME_FILE_BYTES",
    "RuntimeDependencyCatalog",
    "RuntimeDependencyCatalogError",
    "RuntimeDependencyError",
    "RuntimeDependencyVerificationError",
]
