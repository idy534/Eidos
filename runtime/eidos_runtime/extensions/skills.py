from __future__ import annotations

from eidos_runtime.infrastructure import local_files

import codecs
from collections.abc import Iterator
from contextlib import closing, contextmanager, ExitStack
from dataclasses import dataclass
import hashlib
from html import escape
import io
from itertools import islice
import json
import logging
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import stat
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from typing import Callable, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, ValidationError
from rapidfuzz import process, fuzz

from eidos_runtime.extensions.plugins import PluginCatalog, PluginImportError
from eidos_runtime.db.errors import StorageError
from eidos_runtime.extensions.skill_manifest import (
    SkillAgentMetadata,
    SkillManifestError,
    load_skill_agent_metadata,
    parse_skill_manifest,
    skill_document,
)
from eidos_runtime.file_limits import (
    MAX_SKILL_FILE_BYTES, MAX_SKILL_TOTAL_BYTES, MAX_SKILL_FILES,
)
from eidos_runtime.sandbox.sensitive import SensitiveScanError, default_scanner
from eidos_runtime.protocol.schemas import SkillMetadataDto
from eidos_runtime.tools.registry import ToolProvenance, ToolRegistryEntry, ToolSpec
from eidos_runtime.tools.contracts import (
    SKILL_READ_PAGE_BYTES,
    SKILL_RESOURCE_METADATA_BYTES,
    SKILL_RESOURCE_MAX_ENTRIES,
    SkillChangeResultData,
    SkillCreateInput,
    SkillInstallInput,
    SkillReadInput,
    SkillReadResourceInput,
    SkillReadResultData,
    SkillResourceEntry,
    SkillResourceResultData,
    result_model,
)


MAX_SKILLS = 64
MAX_SKILL_BYTES = MAX_SKILL_FILE_BYTES
MAX_RESOURCE_BYTES = MAX_SKILL_FILE_BYTES
MAX_CATALOG_BYTES = 16 * 1024
MAX_SKILL_ARCHIVE_BYTES = 128 * 1024 * 1024
MAX_SKILL_ARCHIVE_EXPANDED_BYTES = 256 * 1024 * 1024
BUNDLED_SYSTEM_SKILLS = (
    Path(__file__).resolve().parents[1] / "resources" / "skills" / ".system"
)
SkillSourceKind = Literal["plugin", "user", "system", "project"]
# Project Skills live in ``<directory>/skills`` of the Session workspace. The
# Codex (.agents) and Claude Code (.claude) layouts are read as they are; for a
# name found in several, the earlier directory wins.
PROJECT_SKILL_DIRECTORIES = (".eidos", ".agents", ".claude")
PROJECT_SKILL_CATALOG_SECTION = "project-skill-catalog"
logger = logging.getLogger(__name__)


class SkillReadError(ValueError):
    def __init__(
        self, code: str, *, summary: str | None = None,
        data: SkillResourceResultData | None = None,
    ) -> None:
        super().__init__(code)
        self.summary = summary
        self.data = data


class _FrozenSkillModel(BaseModel):
    model_config = ConfigDict(frozen=True, strict=True, extra="forbid")


class SkillCatalogEntry(_FrozenSkillModel):
    qualified_id: str
    name: str
    description: str
    source_identity: str
    source_version: str
    source_hash: str
    content_hash: str
    main_resource_locator: str
    source_kind: SkillSourceKind = "user"
    allow_implicit_invocation: bool | None = None


class SkillCatalogSnapshot(_FrozenSkillModel):
    schema_version: Literal[1] = 1
    catalog_hash: str
    entries: tuple[SkillCatalogEntry, ...]

    def canonical_hash(self) -> str:
        return _catalog_hash(self.entries)


class SelectedSkillSet(_FrozenSkillModel):
    schema_version: Literal[1] = 1
    turn_id: str
    selected_qualified_ids: tuple[str, ...]


class RetainedContextSection(_FrozenSkillModel):
    section_id: str
    version: str
    role: Literal["developer", "user"]
    source: str | None = None
    content: str

    def as_model_item(self) -> dict[str, object]:
        return {
            "type": "context",
            "source": self.source or self.section_id,
            "sectionId": self.section_id,
            "version": self.version,
            "content": self.content,
        }


class _CodeloadRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, new_url):
        parsed = urllib.parse.urlparse(new_url)
        if (
            parsed.scheme != "https"
            or parsed.hostname != "codeload.github.com"
            or parsed.port is not None
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise SkillReadError("skill_download_redirected")
        return super().redirect_request(
            request, file, code, message, headers, new_url
        )


TreeHashMode = Literal["full", "cached", "none"]


@dataclass(frozen=True)
class _SkillSource:
    qualified_id: str
    name: str
    description: str
    root: Path
    source_id: str
    source_version: str
    source_hash: str
    content_hash: str
    agent_metadata: SkillAgentMetadata
    source_kind: SkillSourceKind


class _SkillFiles(dict[str, bytes]):
    def __init__(
        self,
        *args: object,
        executable_paths: frozenset[str] = frozenset(),
        **kwargs: bytes,
    ) -> None:
        super().__init__(*args, **kwargs)
        self.executable_paths = executable_paths


@dataclass(frozen=True)
class SkillCreation:
    name: str
    path: str
    files: dict[str, bytes]
    content_hash: str
    diff: str
    executable_paths: frozenset[str] = frozenset()


# Serializes restores of the deployed system Skill tree. A restore swaps the
# tree with two renames, so readers that fail or find no tree wait here, read
# again, and restore only when the tree is still damaged or missing.
_SYSTEM_SKILLS_LOCK = threading.Lock()
# Data directories whose system Skills this process deployed. Once deployed, a
# missing tree is damage to restore rather than a catalog without system Skills.
_DEPLOYED_SYSTEM_SKILLS: set[Path] = set()
_T = TypeVar("_T")


def deploy_system_skills(data_directory: Path) -> None:
    with _SYSTEM_SKILLS_LOCK:
        _deploy_system_skills(data_directory)
        _DEPLOYED_SYSTEM_SKILLS.add(data_directory)


def _with_system_skill_restore(
    data_directory: Path,
    read: Callable[[], _T],
    *,
    absent: Callable[[], _T],
) -> _T:
    """Read the deployed system Skills, restoring the bundled copy once if needed.

    The deployed tree is a private copy of the bundled one, which Eidos never
    edits after deploy. A failed read means something outside Eidos changed or
    removed it (for example an unsandboxed Python run leaving ``__pycache__``),
    or that a concurrent restore was swapping it. ``read`` must fail, not return
    an empty result, when the tree is missing. Restoring is the same deploy that
    runs at startup and is a no-op when the tree still matches the bundle.
    ``absent`` answers for a data directory this process never deployed.
    """

    root = data_directory / "skills" / ".system"
    if os.path.lexists(root):
        try:
            return read()
        except SkillReadError:
            pass
    with _SYSTEM_SKILLS_LOCK:
        present = os.path.lexists(root)
        if not present and data_directory not in _DEPLOYED_SYSTEM_SKILLS:
            return absent()
        reason = "system_skills_missing"
        if present:
            # A reader queued behind a restore finds the tree already repaired.
            try:
                return read()
            except SkillReadError as error:
                reason = str(error)
        try:
            restored = _deploy_system_skills(data_directory)
        except SkillReadError:
            logger.warning("System skill restore failed reason=%s", reason)
            raise
        if restored:
            logger.warning("Restored system skills from the bundled copy reason=%s", reason)
        try:
            return read()
        except SkillReadError as error:
            logger.warning("System skills unreadable after restore code=%s", error)
            raise


def _deploy_system_skills(data_directory: Path) -> bool:
    """Deploy the bundled system Skills; return whether the tree was rewritten."""
    skills_root = data_directory / "skills"
    _private_directory(skills_root)
    source_files = _read_tree(BUNDLED_SYSTEM_SKILLS, exclude_generated=True)
    source_hash = _tree_hash(source_files)
    destination = skills_root / ".system"
    if destination.exists():
        try:
            if _tree_hash(_read_tree(destination, private=True)) == source_hash:
                return False
        except SkillReadError:
            pass
    staging = skills_root / f".system-stage-{uuid.uuid4().hex}"
    backup = skills_root / f".system-backup-{uuid.uuid4().hex}"
    try:
        _write_tree(staging, source_files)
        if destination.exists():
            local_files.replace(destination, backup)
        local_files.replace(staging, destination)
        _fsync_directory(skills_root)
        if backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
    except Exception:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        if not destination.exists() and backup.exists():
            local_files.replace(backup, destination)
        raise SkillReadError("system_skills_unavailable") from None
    return True


class SkillCatalog:
    def __init__(self, plugins: PluginCatalog) -> None:
        self.plugins = plugins
        self._pinned_sources: dict[str, tuple[_SkillSource, ...]] = {}
        self._pinned_skill_content: dict[
            str, dict[str, str]
        ] = {}

    def catalog(
        self, snapshot: dict[str, object] | SkillCatalogSnapshot
    ) -> list[dict[str, object]]:
        if isinstance(snapshot, SkillCatalogSnapshot):
            return [
                SkillMetadataDto.model_validate({
                    "schemaVersion": 1,
                    "qualifiedId": entry.qualified_id,
                    "name": entry.name,
                    "description": entry.description,
                    "pluginId": entry.source_identity,
                    "pluginVersion": entry.source_version,
                    "pluginHash": entry.source_hash,
                    "contentHash": entry.content_hash,
                }).to_json_value()
                for entry in snapshot.entries
            ]
        entries: list[dict[str, object]] = []
        used_bytes = 2
        sources = self._sources(snapshot, hash_mode="cached")
        expected_hash = snapshot.get("skillCatalogHash")
        legacy_empty = not sources and expected_hash == "0" * 64
        if not legacy_empty and _catalog_hash(tuple(
            _catalog_entry(source) for source in sources
        )) != expected_hash:
            raise SkillReadError("skill_snapshot_invalid")
        for source in sources:
            entry = SkillMetadataDto.model_validate({
                "schemaVersion": 1,
                "qualifiedId": source.qualified_id,
                "name": source.name,
                "description": source.description,
                "pluginId": source.source_id,
                "pluginVersion": source.source_version,
                "pluginHash": source.source_hash,
                "contentHash": source.content_hash,
            }).to_json_value()
            encoded = json.dumps(
                entry, ensure_ascii=False, separators=(",", ":"), sort_keys=True
            ).encode("utf-8")
            if len(entries) >= MAX_SKILLS or used_bytes + len(encoded) > MAX_CATALOG_BYTES:
                return entries
            entries.append(entry)
            used_bytes += len(encoded) + 1
        entries.sort(key=lambda value: str(value["qualifiedId"]).encode("utf-8"))
        if len({entry["qualifiedId"] for entry in entries}) != len(entries):
            raise SkillReadError("skill_catalog_invalid")
        return entries

    def catalog_snapshot(
        self, snapshot: dict[str, object]
    ) -> SkillCatalogSnapshot:
        saved = snapshot.get('skillCatalogSnapshotJson')
        if snapshot.get('skillLeaseVersion') == 1 and isinstance(saved, str):
            catalog = SkillCatalogSnapshot.model_validate_json(saved)
            if catalog.catalog_hash != snapshot.get('skillCatalogHash') or catalog.catalog_hash != catalog.canonical_hash():
                raise SkillReadError('skill_snapshot_invalid')
            # Immutable metadata survives removal of a never-activated root.
            # Actual resources are still checked against this exact entry when
            # leased and activated, including after Runtime restart.
            if catalog.catalog_hash not in self._pinned_sources:
                sources: list[_SkillSource] = []
                content_by_id: dict[str, str] = {}
                for entry in catalog.entries:
                    try:
                        _, source = self._resolve(catalog, entry.qualified_id)
                        content = _read_text(source.root / 'SKILL.md', MAX_SKILL_BYTES)
                        if hashlib.sha256(content.encode('utf-8')).hexdigest() != entry.content_hash:
                            continue
                        sources.append(source)
                        content_by_id[entry.qualified_id] = _scan(content)
                    except SkillReadError:
                        # Removal or version changes of an unused resource do
                        # not prevent unrelated work from restoring its catalog.
                        continue
                self._pinned_sources[catalog.catalog_hash] = tuple(sources)
                self._pinned_skill_content[catalog.catalog_hash] = content_by_id
            return catalog
        sources = self._sources(snapshot, hash_mode="cached")
        entries = tuple(_catalog_entry(source) for source in sources)
        expected_hash = snapshot.get("skillCatalogHash")
        catalog_hash = _catalog_hash(entries)
        if not entries and expected_hash == "0" * 64:
            catalog_hash = str(expected_hash)
        elif expected_hash != catalog_hash:
            raise SkillReadError("skill_snapshot_invalid")
        self._pinned_sources[catalog_hash] = tuple(sources)
        self._pinned_skill_content[catalog_hash] = {
            source.qualified_id: _scan(
                _read_text(
                    source.root / "SKILL.md",
                    MAX_SKILL_BYTES,
                )
            )
            for source in sources
        }
        return SkillCatalogSnapshot(
            catalog_hash=catalog_hash,
            entries=tuple(sorted(
                entries, key=lambda value: value.qualified_id.encode("utf-8")
            )),
        )

    def render_catalog(
        self, snapshot: SkillCatalogSnapshot
    ) -> RetainedContextSection:
        """Installed Skills, which the user chose to trust, as developer guidance."""
        return RetainedContextSection(
            section_id="skill-catalog",
            version=snapshot.catalog_hash,
            role="developer",
            source="skill-catalog",
            content=_render_skill_list(
                "Available Skills for this turn. Each name is the qualifiedId for skill_read.",
                tuple(entry for entry in snapshot.entries if entry.source_kind != "project"),
            ),
        )

    def render_project_catalog(
        self, snapshot: SkillCatalogSnapshot
    ) -> RetainedContextSection | None:
        """Workspace Skills carry the same user-level authority as project rules."""
        entries = tuple(entry for entry in snapshot.entries if entry.source_kind == "project")
        if not entries:
            return None
        return RetainedContextSection(
            section_id=PROJECT_SKILL_CATALOG_SECTION,
            version=snapshot.catalog_hash,
            role="user",
            source=PROJECT_SKILL_CATALOG_SECTION,
            content=_render_skill_list(
                "Project Skills from this workspace's .eidos/skills, .agents/skills or .claude/skills. "
                "Each name is the qualifiedId for skill_read.",
                entries,
            ),
        )

    def select_explicit(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        turn_id: str,
        user_input: str,
        *,
        preferred: frozenset[str] = frozenset(),
    ) -> SelectedSkillSet:
        """Select Skills named in the input.

        A bare name shared by several Skills resolves to the one the user picked
        from the reference list, then to the project Skill; otherwise it is
        ambiguous.
        """
        catalog = self.catalog(snapshot)
        selected: set[str] = set()
        qualified = {
            match.group(1) for match in re.finditer(
                r"@([a-z][a-z0-9_-]{0,63}:[A-Za-z0-9_-]{1,64})",
                user_input,
            )
        }
        available = {str(entry["qualifiedId"]) for entry in catalog}
        selected.update(qualified & available)
        names = {
            match.group(1) for match in re.finditer(
                r"(?:@|\$)([A-Za-z0-9_-]{1,64})(?![A-Za-z0-9_-]|:)",
                user_input,
            )
        }
        for name in names:
            matches = sorted(
                (
                    str(entry["qualifiedId"]) for entry in catalog
                    if entry["name"] == name
                ),
                key=lambda value: value.encode("utf-8"),
            )
            if len(matches) > 1:
                # A workspace holds at most one Skill per name.
                matches = (
                    [value for value in matches if value in preferred]
                    or [value for value in matches if value.startswith("project:")]
                )
                if not matches:
                    raise SkillReadError("skill_reference_ambiguous")
            selected.update(matches)
        return SelectedSkillSet(
            turn_id=turn_id,
            selected_qualified_ids=tuple(sorted(
                selected, key=lambda value: value.encode("utf-8")
            )),
        )

    def render_selected(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        selected: SelectedSkillSet,
    ) -> tuple[RetainedContextSection, ...]:
        sections: list[RetainedContextSection] = []
        for qualified_id in selected.selected_qualified_ids:
            skill = self.read_skill(snapshot, qualified_id, include_resources=True)
            inventory = {
                key: skill[key] for key in _SKILL_INVENTORY_KEYS if key in skill
            }
            sections.append(RetainedContextSection(
                section_id=f"selected-skill:{qualified_id}",
                version=str(skill["contentHash"]),
                role="developer",
                source=str(skill["source"]["pluginId"]),
                content=(
                    (
                        "Skill root and resources: " + json.dumps(
                            inventory, ensure_ascii=False, separators=(",", ":")
                        ) + "\n"
                        if inventory else ""
                    ) + str(skill["content"])
                ),
            ))
        return tuple(sections)

    def extension_snapshot(self, workspace: Path | None = None) -> dict[str, object]:
        """Freeze the Run's extensions; ``workspace`` adds its project Skills."""
        snapshot = self.plugins.extension_snapshot()
        snapshot["excludedSkillIds"] = [
            state.qualified_id for state in self.plugins.store.skill_states()
            if not state.enabled or state.removed
        ]
        if workspace is not None:
            snapshot["skillWorkspaceRoot"] = str(workspace)
        entries = tuple(_catalog_entry(source) for source in self._sources(snapshot, hash_mode="cached"))
        snapshot["skillCatalogHash"] = _catalog_hash(entries)
        snapshot["skillCatalogIds"] = sorted(entry.qualified_id for entry in entries)
        snapshot["skillLeaseVersion"] = 1
        snapshot['skillCatalogSnapshotJson'] = SkillCatalogSnapshot(
            catalog_hash=snapshot['skillCatalogHash'], entries=tuple(sorted(entries, key=lambda entry: entry.qualified_id.encode())),
        ).model_dump_json()
        return snapshot

    def read_skill(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        qualified_id: str,
        *,
        include_resources: bool = False,
    ) -> dict[str, object]:
        """Return the main instructions.

        The default result is also the wire shape of the Desktop ``skill/read``
        response, so it carries no resource inventory. Model-facing callers pass
        ``include_resources`` to add the advisory ``skillRoot``/``resources``
        discovery data, which never blocks reading the instructions.
        """
        metadata, source = self._resolve(snapshot, qualified_id)
        content = (
            self._pinned_skill_content.get(snapshot.catalog_hash, {}).get(
                qualified_id
            )
            if isinstance(snapshot, SkillCatalogSnapshot)
            else None
        )
        if content is None:
            content = _scan(
                _read_text(
                    source.root / "SKILL.md",
                    MAX_SKILL_BYTES,
                )
            )
        return {
            "qualifiedId": qualified_id,
            "content": content,
            **(_skill_resource_inventory(source.root) if include_resources else {}),
            "contentHash": metadata["contentHash"],
            "source": {
                "pluginId": source.source_id,
                "pluginVersion": source.source_version,
                "pluginHash": source.source_hash,
            },
        }

    def read_resource(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        qualified_id: str,
        resource_path: str,
    ) -> dict[str, object]:
        _metadata, source = self._resolve(snapshot, qualified_id)
        root = source.root
        relative = PurePosixPath(".") if resource_path == "." else _safe_relative(resource_path)
        resource_file = root.joinpath(*relative.parts)
        try:
            _validate_resource_parent_chain(root, relative)
            metadata = resource_file.lstat()
            if local_files.is_link(metadata) or not local_files.owned_by_user(resource_file, metadata):
                raise SkillReadError("skill_path_invalid")
            if stat.S_ISDIR(metadata.st_mode):
                return {
                    "qualifiedId": qualified_id,
                    "resourcePath": relative.as_posix(),
                    "resourceType": "directory",
                    **_skill_resource_listing(root, relative, recursive=False),
                    "source": {"pluginId": source.source_id},
                }
            data = _read_bytes(resource_file, MAX_SKILL_FILE_BYTES)
            if _looks_binary_resource(resource_file, data):
                raise UnicodeDecodeError("utf-8", data, 0, 1, "binary resource")
            text = data.decode("utf-8")
        except FileNotFoundError:
            raise SkillReadError(
                "skill_resource_not_found",
                summary="Resource not found. Use a candidate path or list its parent directory with skill_read_resource.",
                data=SkillResourceResultData(
                    qualifiedId=qualified_id, resourcePath=relative.as_posix(),
                    candidates=_skill_resource_candidates(root, relative.as_posix()),
                ),
            ) from None
        except UnicodeDecodeError:
            raise SkillReadError(
                "skill_resource_not_text",
                summary=(
                    "Binary resource. Use view_image for PNG/JPEG if available; "
                    "otherwise process the file with the Skill's documented script through run_shell."
                ),
                data=SkillResourceResultData(
                    qualifiedId=qualified_id, resourcePath=relative.as_posix(),
                    resourceType="binary", absolutePath=str(root.resolve().joinpath(*relative.parts)),
                    sizeBytes=len(data),
                ),
            ) from None
        except SkillReadError as error:
            if str(error) != "skill_resource_too_large":
                raise
            raise SkillReadError(
                "skill_resource_too_large",
                summary="Resource exceeds the file size limit. Process it with the Skill's documented script through run_shell.",
                data=SkillResourceResultData(
                    qualifiedId=qualified_id, resourcePath=relative.as_posix(),
                    absolutePath=str(root.resolve().joinpath(*relative.parts)),
                    sizeBytes=metadata.st_size, maxBytes=MAX_RESOURCE_BYTES,
                ),
            ) from None
        content = _scan(text)
        return {
            "qualifiedId": qualified_id,
            "resourcePath": relative.as_posix(),
            "content": content,
            "contentHash": hashlib.sha256(data).hexdigest(),
            "source": {"pluginId": source.source_id},
        }

    def metadata(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        qualified_id: str,
    ) -> SkillAgentMetadata:
        """Return optional agents/eidos.yaml metadata from the frozen source."""

        _metadata, source = self._resolve(snapshot, qualified_id)
        return source.agent_metadata

    def context(
        self, snapshot: dict[str, object], user_input: str
    ) -> tuple[dict[str, object], ...]:
        catalog = self.catalog_snapshot(snapshot)
        self.select_explicit(snapshot, "legacy", user_input)
        return (self.render_catalog(catalog).as_model_item(),)

    def _resolve(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        qualified_id: str,
    ) -> tuple[dict[str, object], _SkillSource]:
        metadata = next(
            (entry for entry in self.catalog(snapshot) if entry["qualifiedId"] == qualified_id),
            None,
        )
        if metadata is None:
            raise SkillReadError("skill_unavailable")
        sources = (
            self._pinned_sources.get(snapshot.catalog_hash, ())
            if isinstance(snapshot, SkillCatalogSnapshot)
            else self._sources(snapshot, hash_mode="cached")
        )
        for source in sources:
            if source.qualified_id == qualified_id:
                return metadata, source
        if isinstance(snapshot, SkillCatalogSnapshot):
            entry = next((entry for entry in snapshot.entries if entry.qualified_id == qualified_id), None)
            if entry is not None:
                try:
                    document = local_files.file_uri_to_path(entry.main_resource_locator)
                except ValueError:
                    raise SkillReadError('skill_snapshot_invalid') from None
                if document.name != 'SKILL.md':
                    raise SkillReadError('skill_snapshot_invalid')
                root = document.parent
                if entry.source_kind == 'plugin':
                    self._manifest_for_snapshot({
                        'id': entry.source_identity, 'version': entry.source_version,
                        'contentHash': entry.source_hash,
                    })
                def read_source() -> _SkillSource:
                    return _source(
                        qualified_id[:-len(entry.name)], root, entry.source_identity, entry.source_version,
                        # A personal Skill directory is writable by its own scripts
                        # (caches, outputs). Its tree hash is recorded provenance; the
                        # instruction identity is the SKILL.md content hash below.
                        entry.source_hash if entry.source_kind in {'plugin', 'user', 'project'} else None,
                        private=entry.source_kind == 'system', owned=entry.source_kind != 'system', source_kind=entry.source_kind,
                    )
                data_directory = self.plugins.store.data_directory
                source = (
                    _with_system_skill_restore(data_directory, read_source, absent=read_source)
                    if entry.source_kind == 'system' and data_directory is not None
                    else read_source()
                )
                if _catalog_entry(source) != entry:
                    raise SkillReadError('skill_snapshot_invalid')
                return metadata, source
        raise SkillReadError("skill_unavailable")

    def _sources(
        self, snapshot: dict[str, object], *, hash_mode: TreeHashMode = "full",
    ) -> list[_SkillSource]:
        sources: list[_SkillSource] = []
        for plugin in _snapshot_plugins(snapshot):
            plugin_id = str(plugin["id"])
            manifest = self._manifest_for_snapshot(plugin)
            for declaration in manifest.skills:
                root = self.plugins.installed_root(plugin_id, version=str(plugin["version"]),
                                                   expected_hash=str(plugin["contentHash"])) / declaration.root
                sources.append(_source(
                    f"{plugin_id}:", root, plugin_id,
                    str(plugin["version"]), str(plugin["contentHash"]),
                    source_kind="plugin",
                    owned=True,
                ))
        data_directory = self.plugins.store.data_directory
        if data_directory is None:
            raise SkillReadError("skill_catalog_invalid")
        skills_root = data_directory / "skills"

        def read_system() -> list[_SkillSource]:
            return _directory_sources(
                skills_root / ".system", "system", "eidos-system", "builtin",
                strict=True,
                source_kind="system",
                hash_mode=hash_mode,
            )

        try:
            sources.extend(_with_system_skill_restore(data_directory, read_system, absent=list))
        except SkillReadError:
            raise SkillReadError("skill_catalog_invalid") from None
        sources.extend(_directory_sources(
            skills_root, "user", "eidos-user", "local",
            source_kind="user",
            hash_mode=hash_mode,
        ))
        excluded = snapshot.get("excludedSkillIds", [])
        ordered = sorted(
            (source for source in sources if source.qualified_id not in excluded),
            key=lambda value: value.qualified_id.encode("utf-8"),
        )
        if len(ordered) > MAX_SKILLS or len({value.qualified_id for value in ordered}) != len(ordered):
            raise SkillReadError("skill_catalog_invalid")
        workspace = snapshot.get("skillWorkspaceRoot")
        if isinstance(workspace, str):
            # Project Skills take only the room installed Skills leave, so a
            # repository cannot push the catalog over its limit.
            installed = {value.qualified_id for value in ordered}
            project = [
                source for source in _project_sources(Path(workspace), hash_mode=hash_mode)
                if source.qualified_id not in installed and source.qualified_id not in excluded
            ][:MAX_SKILLS - len(ordered)]
            ordered = sorted(
                (*ordered, *project), key=lambda value: value.qualified_id.encode("utf-8"),
            )
        return ordered

    def _manifest_for_snapshot(self, plugin: dict[str, object]):
        try:
            return self.plugins.package(str(plugin["id"]), expected_hash=str(plugin["contentHash"])).manifest
        except PluginImportError:
            raise SkillReadError("skill_unavailable") from None

    def tool_entries(
        self,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        *,
        activate_model_read: Callable[[str], object] | None = None,
    ) -> tuple[ToolRegistryEntry, ...]:
        return (
            _skill_entry(
                "skill_read",
                _SkillReadAdapter(self, snapshot, activate_model_read),
            ),
            _skill_entry(
                "skill_read_resource", _SkillResourceAdapter(self, snapshot, activate_model_read)
            ),
            _skill_create_entry(_SkillCreateAdapter(self)),
            _skill_install_entry(_SkillInstallAdapter(self)),
        )


class _SkillReadAdapter:
    def __init__(
        self,
        catalog: SkillCatalog,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        activate_model_read: Callable[[str], object] | None = None,
    ) -> None:
        self.catalog = catalog
        self.snapshot = snapshot
        self.activate_model_read = activate_model_read

    def execute(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        if cancel.is_set():
            return _skill_error("skill_read", "tool_canceled", "Skill read canceled")
        activation = None
        if self.activate_model_read is not None:
            try:
                activation = self.activate_model_read(str(arguments['qualifiedId']))
            except (RuntimeError, ValueError):
                return _skill_error('skill_read', 'skill_access_unavailable', 'Skill filesystem access is unavailable')
        # The root and resource inventory are discovery data for the first
        # page. Continuation pages repeat only the instruction text.
        try:
            skill = self.catalog.read_skill(
                self.snapshot, str(arguments["qualifiedId"]),
                include_resources=arguments.get("offset", 0) == 0,
            )
        except SkillReadError as error:
            return _skill_error("skill_read", str(error), "Skill is unavailable")
        active_root = getattr(activation, "canonical_root", None)
        if (
            active_root is not None and "skillRoot" in skill
            and skill["skillRoot"] != str(active_root)
        ):
            return _skill_error("skill_read", "skill_snapshot_invalid", "Skill root changed after activation")
        source = skill["source"]
        assert isinstance(source, dict)
        try:
            page = _skill_content_page(
                str(skill["content"]), arguments.get("offset", 0), arguments.get("maxBytes", SKILL_READ_PAGE_BYTES),
            )
        except SkillReadError as error:
            return _skill_error("skill_read", str(error), "Use a returned nextOffset to continue reading")
        return _skill_success("skill_read", {
            "qualifiedId": skill["qualifiedId"],
            **{key: skill[key] for key in _SKILL_INVENTORY_KEYS if key in skill},
            **page.model_dump(exclude_unset=True),
            "contentHash": skill["contentHash"],
            "pluginId": source["pluginId"],
            "pluginVersion": source["pluginVersion"],
            "pluginHash": source["pluginHash"],
        })


class _SkillResourceAdapter:
    def __init__(
        self,
        catalog: SkillCatalog,
        snapshot: dict[str, object] | SkillCatalogSnapshot,
        activate_model_read: Callable[[str], object] | None = None,
    ) -> None:
        self.catalog = catalog
        self.snapshot = snapshot
        self.activate_model_read = activate_model_read

    def execute(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        if cancel.is_set():
            return _skill_error(
                "skill_read_resource", "tool_canceled", "Skill resource read canceled"
            )
        if self.activate_model_read is not None:
            try:
                self.activate_model_read(str(arguments['qualifiedId']))
            except (RuntimeError, ValueError):
                return _skill_error('skill_read_resource', 'skill_access_unavailable', 'Skill filesystem access is unavailable')
        try:
            resource = self.catalog.read_resource(
                self.snapshot,
                str(arguments["qualifiedId"]),
                str(arguments["resourcePath"]),
            )
        except SkillReadError as error:
            return _skill_error(
                "skill_read_resource", str(error), error.summary or "Skill resource is unavailable",
                data=error.data,
            )
        source = resource["source"]
        assert isinstance(source, dict)
        if resource.get("resourceType") == "directory":
            return _skill_success("skill_read_resource", {
                key: value for key, value in resource.items() if key != "source"
            } | {"pluginId": source["pluginId"]})
        try:
            page = _skill_content_page(
                str(resource["content"]), arguments.get("offset", 0), arguments.get("maxBytes", SKILL_READ_PAGE_BYTES),
            )
        except SkillReadError as error:
            return _skill_error("skill_read_resource", str(error), "Use a returned nextOffset to continue reading")
        return _skill_success("skill_read_resource", {
            "qualifiedId": resource["qualifiedId"],
            "resourcePath": resource["resourcePath"],
            **page.model_dump(exclude_unset=True),
            "contentHash": resource["contentHash"],
            "pluginId": source["pluginId"],
        })


def _skill_content_page(content: str, offset: object, max_bytes: object) -> SkillReadResultData:
    encoded = content.encode("utf-8")
    if (
        type(offset) is not int or not 0 <= offset <= len(encoded)
        or type(max_bytes) is not int or not 4 <= max_bytes <= SKILL_READ_PAGE_BYTES
        or (offset < len(encoded) and encoded[offset] & 0xC0 == 0x80)
    ):
        raise SkillReadError("skill_resource_invalid_offset")
    page = encoded[offset:offset + max_bytes].decode("utf-8", errors="ignore")
    # Leave room for metadata within the 48 KiB model result envelope, even
    # when control characters require six-byte JSON escapes.
    while len(json.dumps(page, ensure_ascii=False).encode("utf-8")) > 36 * 1024:
        page = page[:len(page) // 2]
    end = offset + len(page.encode("utf-8"))
    return SkillReadResultData(
        content=page, startByte=offset, endByte=end, totalBytes=len(encoded),
        nextOffset=end if end < len(encoded) else None,
    )


class _SkillCreateAdapter:
    def __init__(self, catalog: SkillCatalog) -> None:
        self.catalog = catalog

    def execute(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        return _skill_error(
            "skill_create", "approval_required", "Skill creation requires approval"
        )

    def prepare_eidos_state(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> SkillCreation | dict[str, object]:
        if cancel.is_set():
            return _skill_error("skill_create", "tool_canceled", "Skill creation canceled")
        if self.catalog.plugins.store.data_directory is None:
            return _skill_error("skill_create", "skill_store_unavailable", "Skill store is unavailable")
        name = str(arguments["name"])
        skills_root = self.catalog.plugins.store.data_directory / "skills"
        destination = skills_root / name
        if (
            os.path.lexists(destination)
            or os.path.lexists(skills_root / ".system" / name)
            or os.path.lexists(BUNDLED_SYSTEM_SKILLS / name)
        ):
            return _skill_error("skill_create", "skill_already_exists", "Skill already exists")
        description = str(arguments["description"])
        instructions = str(arguments["instructions"])
        files = {"SKILL.md": skill_document(name, description, instructions)}
        for resource in arguments.get("files", []):
            assert isinstance(resource, dict)
            files[str(resource["path"])] = str(resource["content"]).encode("utf-8")
        content_hash = _tree_hash(files)
        logical_path = f"~/.eidos/skills/{name}/SKILL.md"
        return SkillCreation(
            name, logical_path, files, content_hash,
            _created_tree_diff(name, files),
            executable_paths=getattr(files, "executable_paths", frozenset()),
        )

    def commit_eidos_state(
        self, creation: SkillCreation, cancel: threading.Event
    ) -> dict[str, object]:
        return _commit_skill_tree(self.catalog, creation, cancel, "skill_create")


class _SkillInstallAdapter:
    def __init__(self, catalog: SkillCatalog) -> None:
        self.catalog = catalog

    def execute(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> dict[str, object]:
        return _skill_error(
            "skill_install", "approval_required", "Skill installation requires approval"
        )

    def requires_network(self, arguments: dict[str, object]) -> bool:
        return arguments.get("url") is not None

    def prepare_eidos_state(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> SkillCreation | dict[str, object]:
        """Copy a complete local skill directory; no network is involved."""
        if cancel.is_set():
            return _skill_error("skill_install", "tool_canceled", "Skill installation canceled")
        data_directory = self.catalog.plugins.store.data_directory
        if data_directory is None:
            return _skill_error("skill_install", "skill_store_unavailable", "Skill store is unavailable")
        try:
            source, name, files = _read_local_skill(str(arguments["path"]), data_directory)
        except SkillReadError as error:
            return _skill_error("skill_install", str(error), _LOCAL_SKILL_ERRORS.get(
                str(error), "Skill directory could not be read",
            ))
        if cancel.is_set():
            return _skill_error("skill_install", "tool_canceled", "Skill installation canceled")
        return self._creation(name, files, source=str(source))

    def _creation(
        self, name: str, files: _SkillFiles, *, source: str | None = None,
    ) -> SkillCreation | dict[str, object]:
        data_directory = self.catalog.plugins.store.data_directory
        if data_directory is None:
            return _skill_error("skill_install", "skill_store_unavailable", "Skill store is unavailable")
        skills_root = data_directory / "skills"
        if (
            os.path.lexists(skills_root / name)
            or os.path.lexists(skills_root / ".system" / name)
            or os.path.lexists(BUNDLED_SYSTEM_SKILLS / name)
        ):
            return _skill_error("skill_install", "skill_already_exists", "Skill already exists")
        return SkillCreation(
            name,
            f"~/.eidos/skills/{name}",
            files,
            _tree_hash(files),
            _installed_tree_manifest(name, files, source=source),
            executable_paths=getattr(files, "executable_paths", frozenset()),
        )

    def network_approval_details(self, arguments: dict[str, object]) -> dict[str, object]:
        owner, repo, ref, path = _parse_github_skill_url(str(arguments["url"]))
        return {
            "hosts": ["codeload.github.com:443"],
            "target": f"{owner}/{repo}@{ref}:{path}",
        }

    def download_eidos_state(
        self, arguments: dict[str, object], cancel: threading.Event
    ) -> SkillCreation | dict[str, object]:
        if cancel.is_set():
            return _skill_error("skill_install", "tool_canceled", "Skill installation canceled")
        try:
            name, files = _download_github_skill(str(arguments["url"]), cancel)
        except SkillReadError as error:
            return _skill_error("skill_install", str(error), "Skill could not be downloaded")
        if cancel.is_set():
            return _skill_error("skill_install", "tool_canceled", "Skill installation canceled")
        return self._creation(name, files)

    def commit_eidos_state(
        self, creation: SkillCreation, cancel: threading.Event
    ) -> dict[str, object]:
        return _commit_skill_tree(self.catalog, creation, cancel, "skill_install")


def _skill_entry(name: str, adapter: object) -> ToolRegistryEntry:
    is_resource = name == "skill_read_resource"
    input_model = SkillReadResourceInput if is_resource else SkillReadInput
    data_model = SkillResourceResultData if is_resource else SkillReadResultData
    schema = input_model.model_json_schema(by_alias=True)
    content_hash = hashlib.sha256(name.encode("utf-8")).hexdigest()
    return ToolRegistryEntry(
        spec=ToolSpec.model_validate({
            "name": name,
            "description": (
                "Read a UTF-8 text file bundled with an enabled Skill (references/, scripts/, assets/). "
                "Call skill_read first unless its instructions are already loaded, and use the relative paths in SKILL.md "
                "or its resources list; a directory path returns a listing. "
                "Binary files and running scripts are not handled here: run scripts with run_shell "
                "using <skillRoot>/scripts/... from skill_read. Continue with offset=nextOffset."
                if is_resource else
                "Load the main instructions for an enabled local Skill selected by its exact qualifiedId from the available catalog. "
                "The first page also returns the activated canonical skillRoot and a bounded resources list. "
                "Read these instructions before following the workflow; use skill_read_resource for referenced text resources. Continue with offset=nextOffset "
                "while nextOffset is present. Read subsequent pages by offset without repeating completed work."
            ),
            "sideEffect": "none",
            "approvalRequired": False,
            "timeoutSeconds": 5,
            "batchPolicy": "parallel",
            "visibility": "direct",
            "inputSchema": schema,
            "resultSchema": result_model(data_model).model_json_schema(by_alias=True),
            "modelProjectionPolicy": "skill_resource" if is_resource else "skill_read",
        }),
        provenance=ToolProvenance.model_validate({
            "kind": "builtin",
            "sourceId": "eidos.skill-reader",
            "sourceVersion": "1",
            "contentHash": content_hash,
        }),
        adapter=adapter,  # type: ignore[arg-type]
        input_model=input_model,
        result_data_model=data_model,
    )


def _skill_create_entry(adapter: object) -> ToolRegistryEntry:
    name = "skill_create"
    schema = SkillCreateInput.model_json_schema(by_alias=True)
    encoded = json.dumps(schema, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return ToolRegistryEntry(
        spec=ToolSpec.model_validate({
            "name": name,
            "description": "Create one user skill after explicit approval. Include the complete text resources: up to 4 MiB per file, 8 MiB for the complete skill, and 512 files including SKILL.md. Do not omit resources because of the ordinary 64 KiB tool argument limit; this tool accepts the complete skill tree.",
            "sideEffect": "eidos_state",
            "approvalRequired": True,
            "timeoutSeconds": 5,
            "batchPolicy": "single",
            "visibility": "direct",
            "inputSchema": schema,
            "resultSchema": result_model(
                SkillChangeResultData
            ).model_json_schema(by_alias=True),
            "modelProjectionPolicy": "skill_change",
        }),
        provenance=ToolProvenance.model_validate({
            "kind": "builtin",
            "sourceId": "eidos.skill-creator",
            "sourceVersion": "2",
            "contentHash": hashlib.sha256(encoded).hexdigest(),
        }),
        adapter=adapter,  # type: ignore[arg-type]
        input_model=SkillCreateInput,
        result_data_model=SkillChangeResultData,
    )


def _skill_install_entry(adapter: object) -> ToolRegistryEntry:
    schema = SkillInstallInput.model_json_schema(by_alias=True)
    return ToolRegistryEntry(
        spec=ToolSpec.model_validate({
            "name": "skill_install",
            "description": (
                "Install one complete skill into Eidos after approval. Pass url for a public GitHub "
                "tree (also needs network approval), or path for a local skill directory, such as "
                "one another tool installed under ~/.agents/skills. Eidos copies the whole tree; "
                "do not copy skill files with Shell or recreate them with skill_create."
            ),
            "sideEffect": "eidos_state",
            "approvalRequired": True,
            "timeoutSeconds": 300,
            "batchPolicy": "single",
            "visibility": "direct",
            "inputSchema": schema,
            "resultSchema": result_model(
                SkillChangeResultData
            ).model_json_schema(by_alias=True),
            "modelProjectionPolicy": "skill_change",
        }),
        provenance=ToolProvenance.model_validate({
            "kind": "builtin",
            "sourceId": "eidos.skill-installer",
            "sourceVersion": "2",
            "contentHash": hashlib.sha256(json.dumps(
                schema, separators=(",", ":"), sort_keys=True
            ).encode("utf-8")).hexdigest(),
        }),
        adapter=adapter,  # type: ignore[arg-type]
        input_model=SkillInstallInput,
        result_data_model=SkillChangeResultData,
    )


def _skill_success(tool_name: str, data: dict[str, object]) -> dict[str, object]:
    return {
        "toolContractVersion": 1,
        "schemaVersion": 1,
        "toolName": tool_name,
        "outcome": "success",
        "code": "ok",
        "summary": "Skill content loaded",
        "data": data,
        "sideEffectsMayExist": False,
        "reconciliationRequired": False,
    }


def _skill_error(
    tool_name: str, code: str, summary: str, *, data: SkillResourceResultData | None = None,
) -> dict[str, object]:
    return {
        "toolContractVersion": 1,
        "schemaVersion": 1,
        "toolName": tool_name,
        "outcome": "unavailable" if code == "skill_unavailable" else "error",
        "code": code,
        "summary": summary,
        "data": data.model_dump(mode="json", exclude_unset=True) if data is not None else {},
        "sideEffectsMayExist": False,
        "reconciliationRequired": False,
    }


def _created_tree_diff(name: str, files: dict[str, bytes]) -> str:
    lines: list[str] = []
    for relative in sorted(files, key=lambda value: value.encode("utf-8")):
        lines.extend(("--- /dev/null", f"+++ ~/.eidos/skills/{name}/{relative}"))
        lines.extend(f"+{line}" for line in files[relative].decode("utf-8").splitlines())
        lines.append("")
    return "\n".join(lines)


def _installed_tree_manifest(
    name: str, files: dict[str, bytes], *, source: str | None = None,
) -> str:
    lines = [f"Install complete skill tree at ~/.eidos/skills/{name}/"]
    if source is not None:
        lines.append(f"Copied from local directory {source}/")
    for relative in sorted(files, key=lambda value: value.encode("utf-8")):
        data = files[relative]
        lines.append(
            f"+ {relative} ({len(data)} bytes, sha256:{hashlib.sha256(data).hexdigest()})"
        )
    return "\n".join(lines) + "\n"


def _commit_skill_tree(
    catalog: SkillCatalog,
    creation: SkillCreation,
    cancel: threading.Event,
    tool_name: str,
) -> dict[str, object]:
    if cancel.is_set():
        return _skill_error(tool_name, "tool_canceled", "Skill change canceled")
    if any(
        state.qualified_id == f"user:{creation.name}" and state.cleanup_pending
        for state in catalog.plugins.store.skill_states()
    ):
        return _skill_error(tool_name, "skill_cleanup_pending", "Previous skill removal is still pending")
    data_directory = catalog.plugins.store.data_directory
    if data_directory is None:
        return _skill_error(tool_name, "skill_store_unavailable", "Skill store is unavailable")
    skills_root = data_directory / "skills"
    destination = skills_root / creation.name
    staging = skills_root / f".skill-stage-{uuid.uuid4().hex}"
    committed = False
    try:
        _private_directory(skills_root)
        if (
            os.path.lexists(destination)
            or os.path.lexists(skills_root / ".system" / creation.name)
            or os.path.lexists(BUNDLED_SYSTEM_SKILLS / creation.name)
        ):
            return _skill_error(tool_name, "skill_already_exists", "Skill already exists")
        _write_tree(staging, creation.files, creation.executable_paths)
        if os.path.lexists(destination):
            shutil.rmtree(staging, ignore_errors=True)
            return _skill_error(tool_name, "skill_already_exists", "Skill already exists")
        local_files.replace(staging, destination)
        committed = True
        _fsync_directory(skills_root)
        catalog.plugins.store.restore_removed_skill(f"user:{creation.name}")
    except (OSError, SkillReadError, StorageError, sqlite3.Error):
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        result = _skill_error(tool_name, "skill_write_failed", "Skill could not be written")
        if committed:
            result["sideEffectsMayExist"] = True
            result["reconciliationRequired"] = True
        return result
    return {
        "toolContractVersion": 1,
        "schemaVersion": 1,
        "toolName": tool_name,
        "outcome": "success",
        "code": "ok",
        "summary": "User skill installed" if tool_name == "skill_install" else "User skill created",
        "data": {
            "path": creation.path,
            "qualifiedId": f"user:{creation.name}",
            "contentHash": creation.content_hash,
        },
        "sideEffectsMayExist": False,
        "reconciliationRequired": False,
    }


def _parse_github_skill_url(url: str) -> tuple[str, str, str, str]:
    parsed = urllib.parse.urlparse(url)
    if (
        parsed.scheme != "https"
        or parsed.hostname != "github.com"
        or parsed.port is not None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise SkillReadError("skill_url_invalid")
    parts = [part for part in parsed.path.split("/") if part]
    if len(parts) < 5 or parts[2] != "tree":
        raise SkillReadError("skill_url_invalid")
    owner, repo, ref = parts[0], parts[1].removesuffix(".git"), parts[3]
    path_parts = parts[4:]
    component = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")
    if (
        not component.fullmatch(owner)
        or not component.fullmatch(repo)
        or not ref
        or any(character in ref for character in "\x00\r\n/")
        or any(part in {"", ".", ".."} for part in path_parts)
    ):
        raise SkillReadError("skill_url_invalid")
    return owner, repo, ref, "/".join(path_parts)


def _download_github_skill(
    url: str, cancel: threading.Event
) -> tuple[str, _SkillFiles]:
    owner, repo, ref, source_path = _parse_github_skill_url(url)
    archive_url = (
        "https://codeload.github.com/"
        f"{urllib.parse.quote(owner, safe='')}/"
        f"{urllib.parse.quote(repo, safe='')}/zip/"
        f"{urllib.parse.quote(ref, safe='')}"
    )
    request = urllib.request.Request(
        archive_url, headers={"User-Agent": "eidos-skill-installer"}
    )
    try:
        opener = urllib.request.build_opener(_CodeloadRedirectHandler())
        with opener.open(request, timeout=30) as response:
            if urllib.parse.urlparse(response.geturl()).hostname != "codeload.github.com":
                raise SkillReadError("skill_download_redirected")
            payload = bytearray()
            while True:
                if cancel.is_set():
                    raise SkillReadError("tool_canceled")
                chunk = response.read(min(64 * 1024, MAX_SKILL_ARCHIVE_BYTES + 1 - len(payload)))
                if not chunk:
                    break
                payload.extend(chunk)
                if len(payload) > MAX_SKILL_ARCHIVE_BYTES:
                    raise SkillReadError("skill_archive_too_large")
    except (OSError, urllib.error.URLError, ValueError):
        raise SkillReadError("skill_download_failed") from None

    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as bundle:
            expanded = 0
            roots: set[str] = set()
            entries: list[tuple[zipfile.ZipInfo, PurePosixPath]] = []
            for entry in bundle.infolist():
                pure = PurePosixPath(entry.filename)
                if pure.is_absolute() or any(part == ".." for part in pure.parts):
                    raise SkillReadError("skill_archive_unsafe")
                expanded += entry.file_size
                if expanded > MAX_SKILL_ARCHIVE_EXPANDED_BYTES:
                    raise SkillReadError("skill_archive_too_large")
                if pure.parts:
                    roots.add(pure.parts[0])
                entries.append((entry, pure))
            if len(roots) != 1:
                raise SkillReadError("skill_archive_invalid")

            source = PurePosixPath(next(iter(roots))) / PurePosixPath(source_path)
            files = _SkillFiles()
            executable_paths: set[str] = set()
            total = 0
            for entry, pure in entries:
                try:
                    relative = pure.relative_to(source)
                except ValueError:
                    continue
                mode = (entry.external_attr >> 16) & 0xFFFF
                kind = stat.S_IFMT(mode)
                if (
                    stat.S_ISLNK(mode)
                    or kind and kind not in {stat.S_IFREG, stat.S_IFDIR}
                    or entry.file_size > MAX_SKILL_FILE_BYTES
                ):
                    raise SkillReadError("skill_archive_unsafe")
                if relative == PurePosixPath(".") or entry.is_dir():
                    continue
                relative_name = _safe_relative(relative.as_posix()).as_posix()
                if (
                    relative_name in files
                    or any(parent.as_posix() in files for parent in relative.parents)
                    or any(existing.startswith(relative_name + "/") for existing in files)
                ):
                    raise SkillReadError("skill_archive_unsafe")
                data = bundle.read(entry)
                total += len(data)
                files[relative_name] = data
                if mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH):
                    executable_paths.add(relative_name)
                if len(files) > MAX_SKILL_FILES or total > MAX_SKILL_TOTAL_BYTES:
                    raise SkillReadError("skill_archive_too_large")

            document = files.get("SKILL.md")
            if document is None or len(document) > MAX_SKILL_BYTES or b"\x00" in document:
                raise SkillReadError("skill_metadata_invalid")
            try:
                content = document.decode("utf-8")
            except UnicodeDecodeError:
                raise SkillReadError("skill_metadata_invalid") from None
            name, _description = _frontmatter(content, default_name=source.name)
            if source.name != name:
                raise SkillReadError("skill_metadata_invalid")
            files.executable_paths = frozenset(executable_paths)
            return name, files
    except (OSError, zipfile.BadZipFile):
        raise SkillReadError("skill_archive_invalid") from None


_LOCAL_SKILL_ERRORS = {
    "skill_source_unavailable": "Skill directory does not exist or is not a readable directory",
    "skill_source_protected": "Skills inside Eidos data cannot be installed again",
    "skill_source_unsafe": (
        "Skill directory contains a link, a hard-linked file, a special file or a file owned by another user"
    ),
    "skill_source_too_large": "Skill directory exceeds the installation size or depth limits",
    "skill_metadata_invalid": "SKILL.md is missing or its name does not match the directory name",
}


MAX_LOCAL_SKILL_DEPTH = 32


def _read_local_skill(path: str, data_directory: Path) -> tuple[Path, str, _SkillFiles]:
    """Read a complete local skill tree for installation.

    Traversal stays fd-relative from the canonical root and refuses links,
    hard-linked files, special files and files of other users, so the approved
    manifest is what gets copied and no other location's content rides along.
    Eidos data is excluded: it is never a skill source.
    """
    try:
        root = local_files.canonical_path(path)
    except (OSError, RuntimeError):
        raise SkillReadError("skill_source_unavailable") from None
    try:
        protected = local_files.canonical_path(data_directory)
    except (OSError, RuntimeError):
        protected = Path(data_directory).resolve(strict=False)
    if root == protected or root.is_relative_to(protected) or protected.is_relative_to(root):
        raise SkillReadError("skill_source_protected")
    files = _SkillFiles()
    executable_paths: set[str] = set()
    total = 0

    def read_file(name: str, parent_fd: int, metadata: os.stat_result) -> bytes:
        descriptor = local_files.open_file(name, dir_fd=parent_fd)
        try:
            opened = os.fstat(descriptor)
            if (
                not stat.S_ISREG(opened.st_mode)
                or opened.st_nlink > 1
                or (opened.st_dev, opened.st_ino) != (metadata.st_dev, metadata.st_ino)
            ):
                raise SkillReadError("skill_source_unsafe")
            chunks: list[bytes] = []
            size = 0
            while chunk := os.read(descriptor, min(1024 * 1024, MAX_SKILL_FILE_BYTES + 1 - size)):
                chunks.append(chunk)
                size += len(chunk)
                if size > MAX_SKILL_FILE_BYTES:
                    raise SkillReadError("skill_source_too_large")
            return b"".join(chunks)
        finally:
            os.close(descriptor)

    def walk(descriptor: int, parent: PurePosixPath) -> None:
        nonlocal total
        if len(parent.parts) >= MAX_LOCAL_SKILL_DEPTH:
            raise SkillReadError("skill_source_too_large")
        with local_files.scan_directory(descriptor) as scan:
            names = sorted(entry.name for entry in islice(scan, MAX_SKILL_FILES + 1))
        for name in names:
            if (
                name in _SKILL_RESOURCE_IGNORED_NAMES
                or os.path.splitext(name)[1].lower() in _SKILL_RESOURCE_IGNORED_SUFFIXES
            ):
                continue
            relative = parent / name
            try:
                _safe_relative(relative.as_posix())
            except SkillReadError:
                raise SkillReadError("skill_source_unsafe") from None
            if not local_files.valid_relative_parts(relative.parts):
                raise SkillReadError("skill_source_unsafe")
            metadata = local_files.lstat_at(name, descriptor)
            if (
                local_files.is_link(metadata)
                or not local_files.owned_by_user(root.joinpath(*relative.parts), metadata)
            ):
                raise SkillReadError("skill_source_unsafe")
            if stat.S_ISDIR(metadata.st_mode):
                child = local_files.open_directory(name, dir_fd=descriptor)
                try:
                    opened = os.fstat(child)
                    if (opened.st_dev, opened.st_ino) != (metadata.st_dev, metadata.st_ino):
                        raise SkillReadError("skill_source_unsafe")
                    walk(child, relative)
                finally:
                    os.close(child)
                continue
            # A hard link can expose a file whose own path the sandbox denies.
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink > 1:
                raise SkillReadError("skill_source_unsafe")
            if metadata.st_size > MAX_SKILL_FILE_BYTES:
                raise SkillReadError("skill_source_too_large")
            data = read_file(name, descriptor, metadata)
            total += len(data)
            files[relative.as_posix()] = data
            if _is_executable_mode(metadata.st_mode):
                executable_paths.add(relative.as_posix())
            if len(files) > MAX_SKILL_FILES or total > MAX_SKILL_TOTAL_BYTES:
                raise SkillReadError("skill_source_too_large")

    try:
        with _skill_directory_fd(root, PurePosixPath(".")) as descriptor:
            walk(descriptor, PurePosixPath("."))
    except SkillReadError as error:
        if str(error) == "skill_path_invalid":
            raise SkillReadError("skill_source_unavailable") from None
        raise
    except OSError:
        raise SkillReadError("skill_source_unavailable") from None
    document = files.get("SKILL.md")
    if document is None or len(document) > MAX_SKILL_BYTES or b"\x00" in document:
        raise SkillReadError("skill_metadata_invalid")
    try:
        content = document.decode("utf-8")
    except UnicodeDecodeError:
        raise SkillReadError("skill_metadata_invalid") from None
    name, _description = _frontmatter(content, default_name=root.name)
    if name != root.name:
        raise SkillReadError("skill_metadata_invalid")
    files.executable_paths = frozenset(executable_paths)
    return root, name, files


def _snapshot_plugins(snapshot: dict[str, object]) -> list[dict[str, object]]:
    plugins = snapshot.get("plugins")
    if not isinstance(plugins, list):
        raise SkillReadError("skill_snapshot_invalid")
    result: list[dict[str, object]] = []
    for plugin in plugins:
        if (
            not isinstance(plugin, dict)
            or set(plugin) != {"id", "version", "contentHash"}
            or not all(isinstance(value, str) for value in plugin.values())
        ):
            raise SkillReadError("skill_snapshot_invalid")
        result.append(plugin)
    return sorted(result, key=lambda value: str(value["id"]).encode("utf-8"))


def _source(
    prefix: str,
    root: Path,
    source_id: str,
    source_version: str,
    source_hash: str | None = None,
    *,
    private: bool = False,
    owned: bool = False,
    source_kind: SkillSourceKind = "user",
    hash_mode: TreeHashMode = "full",
) -> _SkillSource:
    content = _read_text(root / "SKILL.md", MAX_SKILL_BYTES)
    try:
        manifest = parse_skill_manifest(content, lambda: root.name)
    except SkillManifestError:
        raise SkillReadError("skill_metadata_invalid") from None
    name, description = manifest.name, manifest.description
    if root.name != name:
        raise SkillReadError("skill_metadata_invalid")
    content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
    if source_hash:
        resolved_source_hash = source_hash
    elif hash_mode == "none":
        resolved_source_hash = ""
    elif hash_mode == "cached":
        resolved_source_hash = _cached_tree_hash(root, private=private, owned=owned)
    else:
        resolved_source_hash = _tree_hash(
            _read_tree(
                root,
                private=private,
                owned=owned,
            )
        )
    return _SkillSource(
        f"{prefix}{name}", name, description, root,
        source_id, source_version, resolved_source_hash, content_hash,
        load_skill_agent_metadata(root),
        source_kind,
    )


def _directory_sources(
    root: Path,
    prefix: str,
    source_id: str,
    source_version: str,
    *,
    strict: bool = False,
    source_kind: SkillSourceKind = "user",
    hash_mode: TreeHashMode = "full",
) -> list[_SkillSource]:
    if not root.exists():
        if strict:
            # The system tree's caller decides whether a missing tree is
            # expected; here it can only be a concurrent swap or a removal.
            raise SkillReadError("skill_catalog_invalid")
        return []
    try:
        metadata = root.lstat()
        if (
            root.is_symlink()
            or not stat.S_ISDIR(metadata.st_mode)
            or not local_files.owned_by_user(root, metadata)
        ):
            raise SkillReadError("skill_catalog_invalid")
        children = sorted(root.iterdir(), key=lambda value: value.name.encode("utf-8"))
    except OSError:
        raise SkillReadError("skill_catalog_invalid") from None
    sources: list[_SkillSource] = []
    for child in children:
        if child.name.startswith("."):
            continue
        try:
            child_metadata = child.lstat()
            if (
                child.is_symlink()
                or not stat.S_ISDIR(child_metadata.st_mode)
                or not local_files.owned_by_user(child, child_metadata)
            ):
                continue
            sources.append(_source(
                f"{prefix}:", child, source_id, source_version,
                private=strict,
                owned=True,
                source_kind=source_kind,
                hash_mode=hash_mode,
            ))
        except (OSError, SkillReadError):
            if strict:
                raise SkillReadError("skill_catalog_invalid") from None
            continue
    return sources


def _render_skill_list(header: str, entries: tuple[SkillCatalogEntry, ...]) -> str:
    lines = [header, "<available_skills>"]
    for entry in entries:
        lines.extend((
            f'  <skill name="{escape(entry.qualified_id, quote=True)}">',
            f"    <description>{escape(entry.description)}</description>",
            "  </skill>",
        ))
    lines.append("</available_skills>")
    return "\n".join(lines)


def _project_sources(workspace: Path, *, hash_mode: TreeHashMode) -> list[_SkillSource]:
    """Read the workspace's project Skill directories without following links.

    A missing or unusable directory only leaves its own Skills out; it never
    blocks the Run's other Skills.
    """
    sources: dict[str, _SkillSource] = {}
    for name in PROJECT_SKILL_DIRECTORIES:
        metadata_directory = workspace / name
        try:
            metadata = metadata_directory.lstat()
        except OSError:
            continue
        if (
            local_files.is_link(metadata)
            or not stat.S_ISDIR(metadata.st_mode)
            or not local_files.owned_by_user(metadata_directory, metadata)
        ):
            continue
        try:
            found = _directory_sources(
                metadata_directory / "skills", "project", "eidos-project", "workspace",
                source_kind="project",
                hash_mode=hash_mode,
            )
        except SkillReadError:
            continue
        for source in found:
            sources.setdefault(source.qualified_id, source)
    return sorted(sources.values(), key=lambda value: value.qualified_id.encode("utf-8"))


def _catalog_entry(source: _SkillSource) -> SkillCatalogEntry:
    try:
        main_resource = (source.root / "SKILL.md").resolve(strict=True).as_uri()
    except (OSError, RuntimeError, ValueError):
        raise SkillReadError("skill_catalog_invalid") from None
    policy = source.agent_metadata.policy
    return SkillCatalogEntry(
        qualified_id=source.qualified_id,
        name=source.name,
        description=_safe_catalog_text(source.description, 1024),
        source_identity=source.source_id,
        source_version=source.source_version,
        source_hash=source.source_hash,
        content_hash=source.content_hash,
        main_resource_locator=main_resource,
        source_kind=source.source_kind,
        allow_implicit_invocation=(
            policy.allow_implicit_invocation if policy is not None else None
        ),
    )


def _catalog_hash(entries: tuple[SkillCatalogEntry, ...]) -> str:
    value = {
        "schemaVersion": 1,
        "entries": [
            entry.model_dump(mode="json")
            for entry in sorted(
                entries, key=lambda item: item.qualified_id.encode("utf-8")
            )
        ],
    }
    return hashlib.sha256(json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")).hexdigest()


def _safe_catalog_text(value: str, limit: int) -> str:
    normalized = value.replace("\r\n", "\n").replace("\r", "\n")
    if (
        not normalized
        or len(normalized.encode("utf-8")) > limit
        or any(
            ord(character) < 32 or ord(character) == 127
            or character in {"\u2028", "\u2029"}
            for character in normalized
        )
    ):
        raise SkillReadError("skill_metadata_invalid")
    return normalized


def _frontmatter(
    content: str, *, default_name: str = "skill"
) -> tuple[str, str]:
    try:
        manifest = parse_skill_manifest(content, default_name)
    except SkillManifestError:
        raise SkillReadError("skill_metadata_invalid") from None
    return manifest.name, manifest.description


_SKILL_INVENTORY_KEYS = ("skillRoot", "resources", "resourcesTruncated")
# Generated or vendored trees never help the model choose a resource, and
# pruning them keeps the bounded scan from being spent on cache files.
_SKILL_RESOURCE_IGNORED_NAMES = frozenset({".DS_Store", "__pycache__", "node_modules", ".git"})
_SKILL_RESOURCE_IGNORED_SUFFIXES = frozenset({".pyc", ".pyo"})
# The inventory has room for 40 entries, so list the files a Skill is built
# around first: top-level documents, scripts, references, then the rest. Static
# assets and agent metadata come last.
_SKILL_RESOURCE_RANK = {"scripts": 1, "references": 2, "assets": 4, "agents": 5}


def _skill_resource_rank(path: PurePosixPath) -> tuple[int, int, bytes]:
    rank = 0 if len(path.parts) == 1 else _SKILL_RESOURCE_RANK.get(path.parts[0], 3)
    return rank, len(path.parts), path.as_posix().encode("utf-8")


@contextmanager
def _skill_directory_fd(root: Path, relative: PurePosixPath) -> Iterator[int]:
    """Anchor traversal at the known root without following replaced links."""
    with ExitStack() as stack:
        descriptor = local_files.open_directory(root)
        stack.callback(os.close, descriptor)
        if not local_files.owned_by_user(descriptor, os.fstat(descriptor)):
            raise SkillReadError("skill_path_invalid")
        for part in relative.parts:
            descriptor = local_files.open_directory(part, dir_fd=descriptor)
            stack.callback(os.close, descriptor)
            if not local_files.owned_by_user(descriptor, os.fstat(descriptor)):
                raise SkillReadError("skill_path_invalid")
        yield descriptor


def _walk_skill_resources(
    root: Path, relative: PurePosixPath, *, recursive: bool,
) -> Iterator[tuple[PurePosixPath, os.stat_result, int]]:
    visited = 0

    def walk(descriptor: int, parent: PurePosixPath) -> Iterator[tuple[PurePosixPath, os.stat_result, int]]:
        nonlocal visited
        with local_files.scan_directory(descriptor) as scan:
            entries = list(islice(scan, MAX_SKILL_FILES - visited + 1))
        for entry in sorted(entries, key=lambda value: value.name):
            visited += 1
            if visited > MAX_SKILL_FILES:
                raise SkillReadError("skill_resource_listing_truncated")
            path = parent / entry.name
            try:
                if (
                    len(path.as_posix().encode("utf-8")) > 512
                    or entry.name in _SKILL_RESOURCE_IGNORED_NAMES
                    or os.path.splitext(entry.name)[1].lower() in _SKILL_RESOURCE_IGNORED_SUFFIXES
                ):
                    continue
                _safe_relative(path.as_posix())
                metadata = local_files.lstat_at(entry.name, descriptor)
            except (OSError, UnicodeError, SkillReadError):
                continue
            if local_files.is_link(metadata) or not local_files.owned_by_user(root.joinpath(*path.parts), metadata):
                continue
            is_directory = stat.S_ISDIR(metadata.st_mode)
            if not is_directory and not stat.S_ISREG(metadata.st_mode):
                continue
            yield path, metadata, descriptor
            if recursive and is_directory:
                child = local_files.open_directory(entry.name, dir_fd=descriptor)
                try:
                    opened = os.fstat(child)
                    if (opened.st_dev, opened.st_ino, opened.st_uid) != (metadata.st_dev, metadata.st_ino, metadata.st_uid):
                        raise SkillReadError("skill_path_invalid")
                    yield from walk(child, path)
                finally:
                    os.close(child)

    with _skill_directory_fd(root, relative) as descriptor:
        yield from walk(descriptor, relative)


def _skill_resource_type(
    path: PurePosixPath, metadata: os.stat_result, parent_fd: int,
) -> Literal["text", "binary", "script", "directory"]:
    if stat.S_ISDIR(metadata.st_mode):
        return "directory"
    descriptor = local_files.open_file(path.name, dir_fd=parent_fd)
    try:
        opened = os.fstat(descriptor)
        if (
            not stat.S_ISREG(opened.st_mode)
            or (opened.st_dev, opened.st_ino, opened.st_uid) != (metadata.st_dev, metadata.st_ino, metadata.st_uid)
        ):
            raise SkillReadError("skill_path_invalid")
        sample = os.read(descriptor, 4096)
    finally:
        os.close(descriptor)
    if _looks_binary_resource(Path(path), sample):
        return "binary"
    try:
        codecs.getincrementaldecoder("utf-8")().decode(sample, final=len(sample) >= opened.st_size)
    except UnicodeDecodeError:
        return "binary"
    if sample.startswith(b"#!") or path.suffix.lower() in {
        ".py", ".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".sh", ".bash", ".zsh", ".rb", ".pl", ".lua", ".ps1",
    }:
        return "script"
    return "text"


def _skill_resource_listing(
    root: Path, relative: PurePosixPath = PurePosixPath("."), *, recursive: bool = True,
) -> dict[str, object]:
    result: dict[str, object] = {
        "skillRoot": str(root.resolve(strict=True)), "resources": [], "resourcesTruncated": False,
    }
    resources: list[dict[str, object]] = []
    result["resources"] = resources
    if len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > SKILL_RESOURCE_METADATA_BYTES:
        raise SkillReadError("skill_resource_metadata_too_large")
    # Scan first (bounded by MAX_SKILL_FILES) so the 40 entries can be chosen by
    # priority instead of by directory order, then classify only those entries.
    found: list[tuple[PurePosixPath, os.stat_result]] = []
    try:
        # Explicitly close the generator so all traversal descriptors are
        # released before returning to the runtime.
        with closing(_walk_skill_resources(root, relative, recursive=recursive)) as entries:
            for path, metadata, _parent_fd in entries:
                if recursive and (stat.S_ISDIR(metadata.st_mode) or path.as_posix() == "SKILL.md"):
                    continue
                found.append((path, metadata))
    except SkillReadError as error:
        if str(error) != "skill_resource_listing_truncated":
            raise
        result["resourcesTruncated"] = True
    except OSError:
        raise SkillReadError("skill_path_invalid") from None
    if recursive:
        found.sort(key=lambda item: _skill_resource_rank(item[0]))
    for path, metadata in found:
        if len(resources) >= SKILL_RESOURCE_MAX_ENTRIES:
            result["resourcesTruncated"] = True
            break
        try:
            entry = SkillResourceEntry.model_validate({
                "resourcePath": path.as_posix(),
                "sizeBytes": 0 if stat.S_ISDIR(metadata.st_mode) else metadata.st_size,
                "type": _skill_resource_kind(root, path, metadata),
            }).model_dump(mode="json")
        except (OSError, SkillReadError, ValidationError):
            # Removed or replaced after the scan: withhold it, never follow it.
            result["resourcesTruncated"] = True
            continue
        resources.append(entry)
        if len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > SKILL_RESOURCE_METADATA_BYTES:
            resources.pop()
            result["resourcesTruncated"] = True
            break
    return result


def _skill_resource_kind(
    root: Path, path: PurePosixPath, metadata: os.stat_result,
) -> Literal["text", "binary", "script", "directory"]:
    if stat.S_ISDIR(metadata.st_mode):
        return "directory"
    with _skill_directory_fd(root, path.parent) as parent_fd:
        return _skill_resource_type(path, metadata, parent_fd)


def _skill_resource_inventory(root: Path) -> dict[str, object]:
    """Discovery data for the model; a failure must never block SKILL.md.

    The root was verified when the Skill was activated. When the tree cannot be
    scanned safely the inventory is withheld and marked truncated, so the model
    can still ask ``skill_read_resource`` to list a directory explicitly.
    """
    try:
        return _skill_resource_listing(root)
    except (SkillReadError, ValidationError, OSError, RuntimeError):
        pass
    try:
        canonical = str(root.resolve(strict=True))
    except (OSError, RuntimeError):
        return {}
    return {"skillRoot": canonical, "resources": [], "resourcesTruncated": True}


def _skill_resource_candidates(root: Path, requested: str) -> list[str]:
    def choices() -> Iterator[str]:
        try:
            with closing(_walk_skill_resources(root, PurePosixPath("."), recursive=True)) as entries:
                for path, _metadata, _descriptor in entries:
                    yield path.as_posix()
        except (OSError, SkillReadError):
            return

    with closing(choices()) as paths:
        return [path for path, _score, _index in process.extract(requested, paths, scorer=fuzz.WRatio, limit=5, score_cutoff=40)]


def _safe_relative(value: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if (
        not value or value.startswith("/") or "\\" in value
        or any(part in {"", ".", ".."} for part in value.split("/"))
    ):
        raise SkillReadError("skill_path_invalid")
    return path


def _validate_resource_parent_chain(root: Path, relative: PurePosixPath) -> None:
    try:
        root_metadata = root.lstat()
    except OSError:
        raise SkillReadError("skill_path_invalid") from None
    if stat.S_ISLNK(root_metadata.st_mode) or not stat.S_ISDIR(root_metadata.st_mode):
        raise SkillReadError("skill_path_invalid")
    current = root
    for part in (relative.parts[:-1] if relative.parts else ()):
        current = current / part
        try:
            metadata = current.lstat()
        except FileNotFoundError:
            raise
        except OSError:
            raise SkillReadError("skill_path_invalid") from None
        if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISDIR(metadata.st_mode):
            raise SkillReadError("skill_path_invalid")


def _read_text(path: Path, limit: int) -> str:
    data = _read_bytes(path, limit)
    if b"\x00" in data:
        raise SkillReadError("skill_content_unsupported")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise SkillReadError("skill_content_unsupported") from None


def _read_bytes(path: Path, limit: int) -> bytes:
    try:
        metadata = path.lstat()
        if (
            not stat.S_ISREG(metadata.st_mode)
            or local_files.is_link(metadata)
            or not local_files.owned_by_user(path, metadata)
            or metadata.st_size > limit
        ):
            raise SkillReadError(
                "skill_resource_too_large" if metadata.st_size > limit else "skill_path_invalid"
            )
        descriptor = local_files.open_file(path)
        try:
            opened = os.fstat(descriptor)
            if (opened.st_dev, opened.st_ino) != (metadata.st_dev, metadata.st_ino):
                raise SkillReadError("skill_path_invalid")
            data = os.read(descriptor, limit + 1)
        finally:
            os.close(descriptor)
    except OSError:
        raise SkillReadError("skill_path_invalid") from None
    if len(data) > limit:
        raise SkillReadError("skill_resource_too_large")
    return data


def _looks_binary_resource(path: Path, data: bytes) -> bool:
    if b"\x00" in data:
        return True
    if not data:
        return False
    suffix = path.suffix.lower()
    if suffix in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".docx", ".pptx", ".xlsx", ".so", ".dylib", ".bin"}:
        return True
    return data.startswith((b"\x89PNG\r\n\x1a\n", b"%PDF-", b"PK\x03\x04"))


def _scan(content: str) -> str:
    try:
        return default_scanner().scan_text(content, max_bytes=MAX_SKILL_FILE_BYTES).text
    except SensitiveScanError:
        raise SkillReadError("skill_sensitive_content") from None


def _read_tree(
    root: Path,
    *,
    private: bool = False,
    owned: bool = False,
    exclude_generated: bool = False,
) -> _SkillFiles:
    """Read a Skill tree under its ownership and permission rules.

    ``exclude_generated`` leaves out Finder metadata and Python bytecode caches.
    Only the bundled source uses it: a development checkout and a packaged build
    then deploy the same tree, and the deployed tree compares equal to its
    source because the private read also skips Finder metadata.
    """
    if local_files.WINDOWS and (private or owned):
        return _read_tree_windows(
            root, private=private, owned=owned, exclude_generated=exclude_generated,
        )
    try:
        metadata = root.lstat()
    except OSError:
        raise SkillReadError("system_skills_unavailable") from None
    if (
        root.is_symlink()
        or not stat.S_ISDIR(metadata.st_mode)
        or (
            (private or owned)
            and not local_files.owned_by_user(root, metadata)
        )
        or (private and not local_files.has_private_access(root, metadata, 0o700))
    ):
        raise SkillReadError("system_skills_unavailable")
    files = _SkillFiles()
    executable_paths: set[str] = set()
    total = 0
    for directory, names, filenames in os.walk(root, followlinks=False):
        if exclude_generated:
            names[:] = [name for name in names if name != "__pycache__"]
        directory_path = Path(directory)
        for name in [*names, *filenames]:
            if (private or exclude_generated) and name == ".DS_Store" and name in filenames:
                continue
            candidate = directory_path / name
            try:
                entry = candidate.lstat()
            except OSError:
                raise SkillReadError("system_skills_unavailable") from None
            if local_files.is_link(entry):
                raise SkillReadError("system_skills_unavailable")
            if name in names:
                if (
                    not stat.S_ISDIR(entry.st_mode)
                    # Deploy never writes bytecode caches into the private tree.
                    # One here came from a Python run outside the sandbox, and it
                    # can carry private permissions (umask 077, inherited NTFS
                    # ACL) while Python would load it in place of the source.
                    or (private and name == "__pycache__")
                    or (
                        (private or owned)
                        and not local_files.owned_by_user(candidate, entry)
                    )
                    or (private and not local_files.has_private_access(candidate, entry, 0o700))
                ):
                    raise SkillReadError("system_skills_unavailable")
                continue
            if (
                not stat.S_ISREG(entry.st_mode)
                or entry.st_size > MAX_SKILL_FILE_BYTES
                or (
                    (private or owned)
                    and not local_files.owned_by_user(candidate, entry)
                )
                or (
                    private
                    and not local_files.has_private_access(
                        candidate, entry, 0o700 if _is_executable_mode(entry.st_mode) else 0o600,
                    )
                )
            ):
                raise SkillReadError("system_skills_unavailable")
            relative = candidate.relative_to(root).as_posix()
            data = candidate.read_bytes()
            total += len(data)
            files[relative] = data
            if _is_executable_mode(entry.st_mode):
                executable_paths.add(relative)
            if len(files) > MAX_SKILL_FILES or total > MAX_SKILL_TOTAL_BYTES:
                raise SkillReadError("system_skills_unavailable")
    files.executable_paths = frozenset(executable_paths)
    return files


def _read_tree_windows(
    root: Path,
    *,
    private: bool,
    owned: bool,
    exclude_generated: bool,
) -> _SkillFiles:
    from contextlib import nullcontext
    from eidos_runtime.infrastructure import windows_files

    try:
        metadata = root.lstat()
    except OSError:
        raise SkillReadError("system_skills_unavailable") from None
    if local_files.is_link(metadata) or not stat.S_ISDIR(metadata.st_mode):
        raise SkillReadError("system_skills_unavailable")
    try:
        with windows_files.pinned_directory(root):
            if not windows_files.owner_matches(root, private=private):
                raise SkillReadError("system_skills_unavailable")
            files = _SkillFiles()
            executable_paths: set[str] = set()
            total = 0
            for directory, names, filenames in os.walk(root, followlinks=False):
                if exclude_generated:
                    names[:] = [name for name in names if name != "__pycache__"]
                directory_path = Path(directory)
                pin_ctx = (
                    nullcontext()
                    if directory_path == root
                    else windows_files.pinned_directory(directory_path)
                )
                with pin_ctx:
                    for name in names:
                        candidate = directory_path / name
                        entry = candidate.lstat()
                        if (
                            local_files.is_link(entry)
                            or not stat.S_ISDIR(entry.st_mode)
                            or (private and name == "__pycache__")
                            or not windows_files.owner_matches(candidate, private=private)
                        ):
                            raise SkillReadError("system_skills_unavailable")
                    for name in filenames:
                        if (private or exclude_generated) and name == ".DS_Store":
                            continue
                        candidate = directory_path / name
                        entry = candidate.lstat()
                        if (
                            local_files.is_link(entry)
                            or not stat.S_ISREG(entry.st_mode)
                            or entry.st_size > MAX_SKILL_FILE_BYTES
                        ):
                            raise SkillReadError("system_skills_unavailable")
                        data = windows_files.read_verified_file(
                            candidate,
                            max_bytes=MAX_SKILL_FILE_BYTES,
                            private=private,
                            owned=owned,
                        )
                        relative = candidate.relative_to(root).as_posix()
                        total += len(data)
                        files[relative] = data
                        if _is_executable_mode(entry.st_mode):
                            executable_paths.add(relative)
                        if len(files) > MAX_SKILL_FILES or total > MAX_SKILL_TOTAL_BYTES:
                            raise SkillReadError("system_skills_unavailable")
            files.executable_paths = frozenset(executable_paths)
            return files
    except SkillReadError:
        raise
    except OSError:
        raise SkillReadError("system_skills_unavailable") from None


_TREE_HASH_CACHE: dict[tuple[str, bool, bool], tuple[str, str]] = {}
_TREE_HASH_CACHE_LOCK = threading.Lock()
_TREE_HASH_CACHE_LIMIT = 256


def _tree_fingerprint(root: Path) -> str | None:
    """Cheap identity of a tree from metadata only; None when it cannot be read."""

    digest = hashlib.sha256()
    lines: list[str] = []

    def walk(directory: str) -> None:
        with os.scandir(directory) as scanner:
            entries = sorted(scanner, key=lambda value: value.name)
        for entry in entries:
            entry_stat = entry.stat(follow_symlinks=False)
            lines.append(
                f"{entry.path}\0{entry_stat.st_mode}\0{entry_stat.st_size}\0{entry_stat.st_mtime_ns}"
                f"\0{entry_stat.st_ino}\0{entry_stat.st_dev}\0{entry_stat.st_uid}\n"
            )
            if stat.S_ISDIR(entry_stat.st_mode):
                walk(entry.path)

    try:
        top = root.lstat()
        lines.append(f"{top.st_mode}\0{top.st_mtime_ns}\0{top.st_ino}\0{top.st_dev}\0{top.st_uid}\n")
        walk(str(root))
    except (OSError, RecursionError):
        return None
    digest.update("".join(lines).encode("utf-8", "surrogateescape"))
    return digest.hexdigest()


def _cached_tree_hash(root: Path, *, private: bool, owned: bool) -> str:
    """Tree hash for management views, reused while file metadata is unchanged.

    Used only to display provenance. A miss performs the full validated read, so
    the first value is as strict as `_tree_hash(_read_tree(...))`.
    """
    fingerprint = _tree_fingerprint(root)
    key = (str(root), private, owned)
    if fingerprint is not None:
        with _TREE_HASH_CACHE_LOCK:
            hit = _TREE_HASH_CACHE.get(key)
        if hit is not None and hit[0] == fingerprint:
            return hit[1]
    value = _tree_hash(_read_tree(root, private=private, owned=owned))
    if fingerprint is not None:
        with _TREE_HASH_CACHE_LOCK:
            if len(_TREE_HASH_CACHE) >= _TREE_HASH_CACHE_LIMIT:
                _TREE_HASH_CACHE.clear()
            # The fingerprint predates the read, so a concurrent write only causes a
            # harmless recompute on the next call.
            _TREE_HASH_CACHE[key] = (fingerprint, value)
    return value


def _tree_hash(files: dict[str, bytes]) -> str:
    digest = hashlib.sha256()
    for relative in sorted(files, key=lambda value: value.encode("utf-8")):
        name = relative.encode("utf-8")
        digest.update(len(name).to_bytes(4, "big"))
        digest.update(name)
        digest.update(len(files[relative]).to_bytes(8, "big"))
        digest.update(files[relative])
    return digest.hexdigest()


def _write_tree(
    destination: Path,
    files: dict[str, bytes],
    executable_paths: frozenset[str] = frozenset(),
) -> None:
    from contextlib import nullcontext

    if not executable_paths:
        executable_paths = getattr(files, "executable_paths", frozenset())
    destination.mkdir(mode=0o700)
    os.chmod(destination, 0o700)
    if local_files.WINDOWS:
        from eidos_runtime.infrastructure import windows_files

        pin_ctx = windows_files.pinned_directory(destination)
    else:
        pin_ctx = nullcontext()
    verified_parents: set[Path] = {destination}
    with pin_ctx:
        for relative, data in files.items():
            safe_relative = _safe_relative(relative)
            target = destination.joinpath(*safe_relative.parts)
            # mkdir(parents=True) applies mode only to the leaf. Deep resource
            # trees need every intermediate directory to satisfy private reads.
            parent = destination
            for part in safe_relative.parts[:-1]:
                parent = parent / part
                if parent not in verified_parents:
                    _private_directory(parent)
                    verified_parents.add(parent)
            mode = 0o700 if safe_relative.as_posix() in executable_paths else 0o600
            descriptor = local_files.open_file(
                target,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                mode,
            )
            try:
                local_files.set_file_mode(descriptor, mode)
                offset = 0
                while offset < len(data):
                    offset += os.write(descriptor, data[offset:])
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
    _fsync_directory(destination)


def _is_executable_mode(mode: int) -> bool:
    return bool(mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH))


def _private_directory(path: Path) -> None:
    if path.is_symlink():
        raise SkillReadError("skill_catalog_invalid")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    metadata = path.stat()
    if not stat.S_ISDIR(metadata.st_mode) or not local_files.owned_by_user(path, metadata):
        raise SkillReadError("skill_catalog_invalid")
    if local_files.WINDOWS:
        if not local_files.has_private_access(path, metadata, 0o700):
            raise SkillReadError("skill_catalog_invalid")
    else:
        os.chmod(path, 0o700)


def _fsync_directory(path: Path) -> None:
    local_files.sync_directory(path)
