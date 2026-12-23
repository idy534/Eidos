"""Explicit local data backup; only the current document-memory format is accepted."""

from __future__ import annotations

from contextlib import closing
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import stat
import tempfile
import zipfile
from typing import Literal

from pydantic import Field, ValidationError

from eidos_runtime.application.agent_catalog import AgentCatalog
from eidos_runtime.db.layout import collect_unreferenced_blobs, iter_blob_references
from eidos_runtime.db.json_blobs import JsonBlobStore
from eidos_runtime.infrastructure import local_files
from eidos_runtime.db.schema import (
    SCHEMA_VERSION,
    V40_SCHEMA_VERSION,
    V41_SCHEMA_VERSION,
    V42_SCHEMA_VERSION,
    V43_SCHEMA_VERSION,
    V44_SCHEMA_VERSION,
    V45_SCHEMA_VERSION,
    V46_SCHEMA_VERSION,
    V47_SCHEMA_VERSION,
    V48_SCHEMA_VERSION,
    V49_SCHEMA_VERSION,
    V50_SCHEMA_VERSION,
    V51_SCHEMA_VERSION,
    V52_SCHEMA_VERSION,
    V53_SCHEMA_VERSION,
    V54_SCHEMA_VERSION,
    V55_SCHEMA_VERSION,
    V56_SCHEMA_VERSION,
    V57_SCHEMA_VERSION,
    V58_SCHEMA_VERSION,
    V59_SCHEMA_VERSION, V60_SCHEMA_VERSION, V61_SCHEMA_VERSION, V62_SCHEMA_VERSION,
)
from eidos_runtime.memory.publication import MemoryFiles
from eidos_runtime.memory.repository import MemoryRejected
from eidos_runtime.memory.service import MemoryService
from eidos_runtime.models import EidosFrozenStrictModel

FORMAT = "eidos-data-backup-v2"


class _Manifest(EidosFrozenStrictModel):
    format: Literal["eidos-data-backup-v2"]
    schema_version: int
    memory_refs: list[str] = Field(max_length=100000)
    encrypted: Literal[False]


def backup(service: MemoryService, destination: Path) -> None:
    destination = destination.absolute()
    if destination.suffix != ".zip":
        raise MemoryRejected("data_backup_path_invalid")
    database = service.database
    blobs = database.json_blobs
    descriptor, name = tempfile.mkstemp(prefix=".eidos-backup-", dir=destination.parent)
    local_files.set_file_mode(descriptor, 0o600)
    os.close(descriptor)
    staged = Path(name)
    try:
        with database.lock, blobs.lock, tempfile.TemporaryDirectory() as scratch:
            service.cleanup()
            from eidos_runtime.persistence.session_history import (
                SessionHistoryRepository,
            )

            history = SessionHistoryRepository(database)
            while (
                int(
                    database.connection()
                    .execute(
                        "SELECT value FROM memory_metadata WHERE key='history_cleanup_cursor'"
                    )
                    .fetchone()[0]
                )
                >= 0
            ):
                history.scrub_revoked_memory()
            collect_unreferenced_blobs(database, blobs)
            connection = database.connection()
            if connection.in_transaction:
                raise MemoryRejected("data_backup_busy")
            state = Path(scratch) / "state.sqlite"
            # The copy must be closed before the scratch directory is removed;
            # Windows cannot delete a database file that is still open.
            with closing(sqlite3.connect(state)) as copied:
                connection.backup(copied)
            references = {
                row[0]
                for row in connection.execute(
                    "SELECT file_ref FROM memory_revisions WHERE file_ref IS NOT NULL UNION SELECT file_ref FROM memory_indexes"
                )
            }
            with zipfile.ZipFile(
                staged, "w", compression=zipfile.ZIP_DEFLATED
            ) as archive:
                archive.write(state, "state.sqlite")
                for reference in sorted(references):
                    archive.writestr(
                        "memory/" + reference,
                        service.repository.files.read(reference).encode(),
                    )
                for path in blobs.root.rglob("*.json.gz"):
                    descriptor = local_files.open_file(path)
                    with os.fdopen(descriptor, "rb") as stream:
                        metadata = os.fstat(stream.fileno())
                        if (
                            not stat.S_ISREG(metadata.st_mode)
                            or metadata.st_nlink != 1
                            or metadata.st_size > 32 * 1024 * 1024
                        ):
                            raise MemoryRejected("data_backup_blob_invalid")
                        archive.writestr(
                            "blobs/" + path.relative_to(blobs.root).as_posix(),
                            stream.read(),
                        )
                if database.data_directory is not None:
                    for agent_name, raw in AgentCatalog(
                        database.data_directory
                    ).backup_files():
                        archive.writestr("agents/" + agent_name, raw)
                archive.writestr(
                    "manifest.json",
                    json.dumps(
                        {
                            "format": FORMAT,
                            "schemaVersion": SCHEMA_VERSION,
                            "memoryRefs": sorted(references),
                            "encrypted": False,
                        }
                    ),
                )
        # Windows flushes file buffers only through a writable descriptor.
        with staged.open("r+b" if local_files.WINDOWS else "rb") as stream:
            os.fsync(stream.fileno())
        os.replace(staged, destination)
    finally:
        staged.unlink(missing_ok=True)


def restore(archive_path: Path, destination: Path) -> None:
    if destination.exists():
        raise MemoryRejected("data_restore_requires_new_directory")
    staged = Path(tempfile.mkdtemp(prefix=".eidos-restore-", dir=destination.parent))
    try:
        with zipfile.ZipFile(archive_path) as archive:
            entries = archive.infolist()
            if (
                len(entries) > 100000
                or sum(item.file_size for item in entries) > 1024 * 1024 * 1024
            ):
                raise MemoryRejected("data_restore_too_large")
            names: set[str] = set()
            for item in entries:
                relative = PurePosixPath(item.filename)
                if (
                    item.filename in names
                    or not relative.parts
                    or str(relative) != item.filename
                    or relative.is_absolute()
                    or ".." in relative.parts
                    or "\\" in item.filename
                    or stat.S_ISLNK(item.external_attr >> 16)
                    or item.is_dir()
                    or (item.external_attr >> 16 & 0o170000) not in {0, stat.S_IFREG}
                    or (
                        item.filename not in {"manifest.json", "state.sqlite"}
                        and relative.parts[0] not in {"memory", "blobs", "agents"}
                    )
                ):
                    raise MemoryRejected("data_restore_member_invalid")
                names.add(item.filename)
                if relative.parts[0] == "memory":
                    try:
                        MemoryFiles.reference_parts("/".join(relative.parts[1:]))
                    except ValueError:
                        raise MemoryRejected("data_restore_memory_invalid") from None
            if (
                "manifest.json" not in names
                or archive.getinfo("manifest.json").file_size > 16 * 1024 * 1024
            ):
                raise MemoryRejected("data_restore_manifest_invalid")
            try:
                manifest = _Manifest.model_validate_json(archive.read("manifest.json"))
            except ValidationError:
                raise MemoryRejected("data_restore_format_unsupported") from None
            if manifest.schema_version not in {
                V40_SCHEMA_VERSION,
                V41_SCHEMA_VERSION,
                V42_SCHEMA_VERSION,
                V43_SCHEMA_VERSION,
                V44_SCHEMA_VERSION,
                V45_SCHEMA_VERSION,
                V46_SCHEMA_VERSION,
                V47_SCHEMA_VERSION,
                V48_SCHEMA_VERSION,
                V49_SCHEMA_VERSION,
                V50_SCHEMA_VERSION,
                V51_SCHEMA_VERSION,
                V52_SCHEMA_VERSION,
                V53_SCHEMA_VERSION,
                V54_SCHEMA_VERSION,
                V55_SCHEMA_VERSION,
                V56_SCHEMA_VERSION,
                V57_SCHEMA_VERSION,
                V58_SCHEMA_VERSION,
                V59_SCHEMA_VERSION, V60_SCHEMA_VERSION, V61_SCHEMA_VERSION, V62_SCHEMA_VERSION,
                SCHEMA_VERSION,
            }:
                raise MemoryRejected("data_restore_format_unsupported")
            for item in entries:
                relative = PurePosixPath(item.filename)
                path = staged.joinpath(*relative.parts)
                directory = staged
                for part in relative.parts[:-1]:
                    directory = directory / part
                    directory.mkdir(exist_ok=True, mode=0o700)
                with archive.open(item) as source, path.open("xb") as target:
                    shutil.copyfileobj(source, target, 64 * 1024)
                    target.flush()
                    os.fsync(target.fileno())
                path.chmod(0o600)
            if "state.sqlite" not in names:
                raise MemoryRejected("data_restore_database_missing")
        with closing(sqlite3.connect(staged / "state.sqlite")) as connection, connection:
            if (
                connection.execute("PRAGMA user_version").fetchone()[0]
                != manifest.schema_version
                or connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok"
            ):
                raise MemoryRejected("data_restore_database_invalid")
            expected = {
                row[0]
                for row in connection.execute(
                    "SELECT file_ref FROM memory_revisions WHERE file_ref IS NOT NULL UNION SELECT file_ref FROM memory_indexes"
                )
            }
            if expected != set(manifest.memory_refs):
                raise MemoryRejected("data_restore_memory_invalid")
            for reference in expected:
                try:
                    MemoryFiles.reference_parts(reference)
                except ValueError:
                    raise MemoryRejected("data_restore_memory_invalid") from None
                path = staged / "memory" / reference
                if not path.is_file():
                    raise MemoryRejected("data_restore_memory_invalid")
                metadata = path.stat()
                connection.execute(
                    "UPDATE memory_revisions SET file_size=?,file_mtime_ns=? WHERE file_ref=?",
                    (metadata.st_size, metadata.st_mtime_ns, reference),
                )
            if manifest.schema_version == V40_SCHEMA_VERSION:
                from eidos_runtime.memory.revocation_migration import migrate_memory_source_revocation

                connection.commit()
                migrate_memory_source_revocation(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V41_SCHEMA_VERSION:
                from eidos_runtime.memory.remove_temporary_migration import migrate_remove_temporary_memory

                connection.commit()
                migrate_remove_temporary_memory(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V42_SCHEMA_VERSION:
                from eidos_runtime.memory.flow_migration import migrate_memory_flow
                migrate_memory_flow(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V43_SCHEMA_VERSION:
                from eidos_runtime.db.personalization_migration import migrate_personalization
                connection.commit()
                migrate_personalization(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V44_SCHEMA_VERSION:
                from eidos_runtime.db.project_workspaces_migration import migrate_project_workspaces
                connection.commit()
                migrate_project_workspaces(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V45_SCHEMA_VERSION:
                from eidos_runtime.db.project_binding_migration import migrate_project_bindings
                connection.commit()
                migrate_project_bindings(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V46_SCHEMA_VERSION:
                from eidos_runtime.db.worktree_git_identity_migration import migrate_worktree_git_identity
                connection.commit()
                migrate_worktree_git_identity(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V47_SCHEMA_VERSION:
                from eidos_runtime.db.browser_grants_migration import migrate_browser_grants
                connection.commit()
                migrate_browser_grants(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V48_SCHEMA_VERSION:
                from eidos_runtime.db.event_query_migration import migrate_event_query_indexes
                connection.commit()
                migrate_event_query_indexes(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V49_SCHEMA_VERSION:
                from eidos_runtime.db.browser_extension_migration import migrate_browser_extension
                connection.commit()
                migrate_browser_extension(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V50_SCHEMA_VERSION:
                from eidos_runtime.db.goal_migration import migrate_goals
                connection.commit()
                migrate_goals(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V51_SCHEMA_VERSION:
                from eidos_runtime.db.goal_migration import migrate_goal_composer
                migrate_goal_composer(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V52_SCHEMA_VERSION:
                from eidos_runtime.db.shell_display_migration import migrate_shell_display
                migrate_shell_display(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V53_SCHEMA_VERSION:
                from eidos_runtime.memory.usage_migration import migrate_memory_usage
                migrate_memory_usage(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V54_SCHEMA_VERSION:
                from eidos_runtime.db.agent_workspace_migration import migrate_agent_workspaces
                migrate_agent_workspaces(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V55_SCHEMA_VERSION:
                from eidos_runtime.db.team_migration import migrate_teams
                migrate_teams(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V56_SCHEMA_VERSION:
                from eidos_runtime.db.guardrails_migration import migrate_guardrails
                migrate_guardrails(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V57_SCHEMA_VERSION:
                from eidos_runtime.db.tool_attempt_sandbox_migration import migrate_tool_attempt_sandbox
                migrate_tool_attempt_sandbox(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V58_SCHEMA_VERSION:
                from eidos_runtime.db.remote_connections_migration import migrate_remote_connections
                migrate_remote_connections(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V59_SCHEMA_VERSION:
                from eidos_runtime.db.background_tasks_migration import migrate_background_tasks
                migrate_background_tasks(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V60_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_personal
                migrate_personal(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V61_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_personal_turns
                migrate_personal_turns(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V62_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_run_activity
                migrate_run_activity(connection)
            from eidos_runtime.persistence.personal import cancel_restored_dispatches
            cancel_restored_dispatches(connection)
            connection.execute("UPDATE memory_scopes SET mode='read',privacy_epoch=privacy_epoch+1")
            connection.execute(
                "UPDATE memory_metadata SET value='0' WHERE key='legacy_cleanup_pending'"
            )
            JsonBlobStore(staged).verify_references(
                iter_blob_references(connection), byte_limit=1024 * 1024 * 1024
            )
        staged.rename(destination)
    except BaseException:
        shutil.rmtree(staged)
        raise


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(
        description="Restore a current Eidos backup offline into a new directory"
    )
    parser.add_argument("archive", type=Path)
    parser.add_argument("destination", type=Path)
    arguments = parser.parse_args()
    restore(arguments.archive, arguments.destination)
