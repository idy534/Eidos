from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from contextlib import AbstractContextManager, contextmanager
import os
import logging
from pathlib import Path
import sqlite3
import stat
import threading
import uuid
from typing import Callable, Iterator, Mapping, Protocol, TypeVar

from eidos_runtime.db.errors import StorageError
from eidos_runtime.db.schema import REPOSITORY_SCHEMA_SQL
from eidos_runtime.db.schema import (
    SCHEMA_VERSION,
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
    V49_SCHEMA_VERSION,
    V48_SCHEMA_VERSION,
    V47_SCHEMA_VERSION,
    V46_SCHEMA_VERSION,
    V45_SCHEMA_VERSION,
    V44_SCHEMA_VERSION,
    V19_SCHEMA_VERSION,
    V20_SCHEMA_VERSION,
    V21_SCHEMA_VERSION,
    V22_SCHEMA_VERSION,
    V23_SCHEMA_VERSION,
    V24_SCHEMA_VERSION,
    V25_SCHEMA_VERSION,
    V26_SCHEMA_VERSION,
    V27_SCHEMA_VERSION,
    V28_SCHEMA_VERSION,
    V29_SCHEMA_VERSION,
    V30_SCHEMA_VERSION,
    V31_SCHEMA_VERSION,
    V32_SCHEMA_VERSION,
    V33_SCHEMA_VERSION,
    V34_SCHEMA_VERSION,
    V35_SCHEMA_VERSION,
    V36_SCHEMA_VERSION,
    V18_SCHEMA_VERSION,
    V17_SCHEMA_VERSION,
    V16_SCHEMA_VERSION,
    V15_SCHEMA_VERSION,
    V5_SCHEMA_VERSION,
    V5_TO_V6_MIGRATION_SQL,
    V6_SCHEMA_VERSION,
    V6_TO_V7_MIGRATION_SQL,
    V7_SCHEMA_VERSION,
    V7_TO_V8_MIGRATION_SQL,
    V8_SCHEMA_VERSION,
    V8_TO_V9_MIGRATION_SQL,
    V9_SCHEMA_VERSION,
    V9_TO_V10_MIGRATION_SQL,
    V10_SCHEMA_VERSION,
    V10_TO_V11_MIGRATION_SQL,
    V11_TO_V12_MIGRATION_SQL,
    V11_SCHEMA_VERSION,
    V12_SCHEMA_VERSION,
    V13_SCHEMA_VERSION,
    V14_SCHEMA_VERSION,
    PLANNING_SCHEMA_SQL,
    V13_TO_V14_MIGRATION_SQL,
    V12_TO_V13_MIGRATION_SQL,
)
from eidos_runtime.db.thread_history import ThreadHistoryStore
from eidos_runtime.db.runtime_logs import RuntimeLogStore
from eidos_runtime.db.json_blobs import (
    JsonBlobReference,
    JsonBlobStore,
)
from eidos_runtime.telemetry.tracing import startup_phase


logger = logging.getLogger("eidos.runtime.storage")


STATE_DATABASE_NAME = "state.sqlite"
LEGACY_STATE_DATABASE_NAME = "eidos.db"
REPOSITORY_DATABASE_NAME = "repository.sqlite"
THREAD_HISTORY_DATABASE_NAME = "thread_history.sqlite"
LOGS_DATABASE_NAME = "logs.sqlite"
STATE_COMPACTION_MARKER_NAME = "state-compaction.pending"

_AUXILIARY_SCHEMA_VERSION = 1
# v2 keys each generation's FTS rows by ``creation_seq << 32`` so pruning a
# generation deletes one rowid range instead of scanning every FTS row. A v1
# cache is derived data in the old layout; it is discarded and rebuilt.
REPOSITORY_CACHE_VERSION = 2
REPOSITORY_FTS_ROWID_SHIFT = 32


def repository_fts_rowid_range(creation_seq: int) -> tuple[int, int]:
    """Half-open FTS rowid range owned by one repository snapshot."""

    if creation_seq < 1 or creation_seq >= 1 << 30:
        raise StorageError("repository_generation_sequence_invalid")
    start = creation_seq << REPOSITORY_FTS_ROWID_SHIFT
    return start, start + (1 << REPOSITORY_FTS_ROWID_SHIFT)
LOGS_SCHEMA_VERSION = 2
_REPOSITORY_TABLES = (
    "repository_snapshots",
    "repository_files",
    "repository_directories",
    "repository_index_generations",
    "repository_parsed_files",
    "repository_symbols",
    "repository_imports",
    "repository_references",
    "repository_chunks",
    "repository_diagnostics",
)
_REPOSITORY_FTS_COLUMNS = (
    "index_snapshot_id",
    "record_id",
    "path",
    "symbol",
    "body",
    "kind",
    "start_line",
    "end_line",
    "file_hash",
)

THREAD_HISTORY_SCHEMA_SQL = """
CREATE TABLE history_files (
    session_id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    committed_bytes INTEGER NOT NULL DEFAULT 0 CHECK (committed_bytes >= 0),
    last_event_id INTEGER NOT NULL DEFAULT 0 CHECK (last_event_id >= 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE history_events (
    event_id INTEGER PRIMARY KEY,
    session_id TEXT,
    run_id TEXT,
    event_type TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    file_offset INTEGER NOT NULL CHECK (file_offset >= 0),
    record_bytes INTEGER NOT NULL CHECK (record_bytes > 0),
    record_sha256 TEXT NOT NULL,
    relative_path TEXT NOT NULL
);

CREATE INDEX history_events_session_order
ON history_events(session_id, event_id);

CREATE INDEX history_events_run_order
ON history_events(run_id, event_id);
"""

LOGS_SCHEMA_SQL = """
CREATE TABLE log_segments (
    id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    first_timestamp INTEGER NOT NULL,
    last_timestamp INTEGER NOT NULL,
    record_count INTEGER NOT NULL CHECK (record_count >= 0),
    stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0),
    chain_sha256 TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'sealed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX log_segments_time
ON log_segments(last_timestamp DESC);
"""

LOGS_V1_TO_V2_MIGRATION_SQL = """
ALTER TABLE log_segments RENAME COLUMN content_sha256 TO chain_sha256;
"""

LOGS_V1_CHAIN_TO_V2_MIGRATION_SQL = """
SELECT 1;
"""



T = TypeVar("T")


class StateDatabase(Protocol):
    data_directory: Path | None
    lock: AbstractContextManager[object]
    json_blobs: JsonBlobStore

    def connection(self) -> sqlite3.Connection: ...

    def transaction(self) -> AbstractContextManager[sqlite3.Connection]: ...

    def read_snapshot_after_writers(
        self,
    ) -> AbstractContextManager[sqlite3.Connection]: ...


class AuxiliaryDatabase:
    """One private SQLite database with a fixed, single-purpose schema."""

    def __init__(
        self,
        data_directory: Path,
        *,
        name: str,
        schema_sql: str,
        schema_version: int = _AUXILIARY_SCHEMA_VERSION,
        migrations: Mapping[int, str] | None = None,
    ) -> None:
        self.data_directory = data_directory
        self.name = name
        self.schema_sql = schema_sql
        self.schema_version = schema_version
        self.migrations = dict(migrations or {})
        self.lock = threading.RLock()
        self._connection: sqlite3.Connection | None = None

    @property
    def path(self) -> Path:
        return self.data_directory / self.name

    @property
    def raw_connection(self) -> sqlite3.Connection | None:
        return self._connection

    def initialize(self) -> None:
        with self.lock:
            if self._connection is not None:
                raise StorageError("storage is already initialized")
            _prepare_private_database(self.path)
            connection = sqlite3.connect(self.path, check_same_thread=False)
            try:
                connection.row_factory = sqlite3.Row
                connection.execute("PRAGMA foreign_keys = ON")
                connection.execute("PRAGMA journal_mode = WAL")
                connection.execute("PRAGMA busy_timeout = 5000")
                tables = _table_names(connection)
                revision = int(
                    connection.execute("PRAGMA user_version").fetchone()[0]
                )
                if not tables and revision == 0:
                    connection.execute("PRAGMA auto_vacuum = INCREMENTAL")
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n"
                        + self.schema_sql
                        + f"\nPRAGMA user_version = {self.schema_version};\nCOMMIT;"
                    )
                elif revision != self.schema_version:
                    migration = self._migration_for(connection, revision)
                    if migration is None:
                        raise StorageError("schema_revision_unsupported")
                    try:
                        connection.executescript(
                            "BEGIN IMMEDIATE;\n"
                            + migration
                            + f"\nPRAGMA user_version = {self.schema_version};\n"
                            "COMMIT;"
                        )
                    except sqlite3.Error as error:
                        try:
                            connection.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                        raise StorageError("schema_migration_failed") from error
                self._finish_initialization(connection)
                self._connection = connection
            except Exception:
                connection.close()
                raise

    def _finish_initialization(self, connection: sqlite3.Connection) -> None:
        if int(connection.execute("PRAGMA auto_vacuum").fetchone()[0]) == 0:
            connection.execute("PRAGMA auto_vacuum = INCREMENTAL")
            connection.execute("VACUUM")
        _verify_connection(connection)

    def _migration_for(
        self, _connection: sqlite3.Connection, revision: int
    ) -> str | None:
        return self.migrations.get(revision)

    def connection(self) -> sqlite3.Connection:
        if self._connection is None:
            raise StorageError("storage is not initialized")
        return self._connection

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self.lock, self.connection() as connection:
            yield connection

    def execute_idempotent(
        self,
        action: Callable[[sqlite3.Connection], T],
        *,
        operation_id: str | None = None,
        operation_scope: str | None = None,
        operation_request: dict[str, object] | None = None,
    ) -> T:
        if (
            operation_id is not None
            or operation_scope is not None
            or operation_request is not None
        ):
            raise StorageError("auxiliary_database_operation_unsupported")
        with self.transaction() as connection:
            result = action(connection)
        with self.lock:
            self.connection().execute("PRAGMA incremental_vacuum(1024)")
        return result

    def close(self) -> None:
        with self.lock:
            if self._connection is not None:
                self._connection.close()
                self._connection = None


class RepositoryDatabase(AuxiliaryDatabase):
    """The rebuildable repository-intelligence database."""

    def __init__(self, data_directory: Path) -> None:
        super().__init__(
            data_directory,
            name=REPOSITORY_DATABASE_NAME,
            schema_sql=REPOSITORY_SCHEMA_SQL,
            schema_version=REPOSITORY_CACHE_VERSION,
        )
        self._cache_revision = 0
        self._unavailable = False
        self._rebuild_pending = False

    def _finish_initialization(self, connection: sqlite3.Connection) -> None:
        # This rebuildable cache does not gate authoritative Runtime startup.
        if not set((*_REPOSITORY_TABLES, "repository_fts")).issubset(_table_names(connection)):
            raise StorageError("repository_cache_schema_invalid")

    def _migration_for(
        self, connection: sqlite3.Connection, revision: int
    ) -> str | None:
        if 1 <= revision < REPOSITORY_CACHE_VERSION:
            raise StorageError("repository_cache_outdated")
        return super()._migration_for(connection, revision)

    def initialize(self) -> None:
        _prepare_private_directory(self.data_directory)
        was_unavailable = self._unavailable
        try:
            super().initialize()
            self._unavailable = False
            if was_unavailable:
                self._cache_revision += 1
        except sqlite3.DatabaseError as error:
            if _repository_corruption(error):
                self._rebuild()
            else:
                self._unavailable = True
                logger.warning("Repository cache initialization unavailable error_class=%s", type(error).__name__)
        except StorageError as error:
            # Unknown cache revisions and path/permission failures remain closed
            # to indexing. They never authorize discarding an untrusted target.
            if str(error) == "repository_cache_outdated":
                self._replace_outdated()
            elif _repository_corruption(error):
                self._rebuild()
            else:
                self._unavailable = True
                logger.warning("Repository cache initialization unavailable error_class=%s", type(error).__name__)

    def connection(self) -> sqlite3.Connection:
        if self._unavailable:
            raise StorageError("repository_cache_unavailable")
        return super().connection()

    def maintain(self, cancel: threading.Event) -> bool:
        """Check through a separate WAL reader; keep the owner lock short."""
        with self.lock:
            revision = self._cache_revision
            if cancel.is_set():
                return False
            if self._connection is None:
                if self._rebuild_pending:
                    self._rebuild()
                else:
                    self.initialize()
                return self._cache_revision != revision
            _verify_private_database(self.path)
            identity = self.path.stat()

        damaged = False
        reader: sqlite3.Connection | None = None
        try:
            reader = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
            reader.set_progress_handler(lambda: int(cancel.is_set()), 1000)
            reader.execute("BEGIN")
            _verify_connection(reader)
            self._finish_initialization(reader)
        except (sqlite3.DatabaseError, StorageError) as error:
            if cancel.is_set():
                return False
            if not _repository_corruption(error):
                raise
            damaged = True
        finally:
            if reader is not None:
                reader.close()

        with self.lock:
            if self._cache_revision != revision or cancel.is_set():
                return self._cache_revision != revision
            _verify_private_database(self.path)
            current = self.path.stat()
            if (current.st_dev, current.st_ino) != (identity.st_dev, identity.st_ino):
                self.close()
                self._unavailable = True
                self._cache_revision += 1
                return True
            if damaged:
                self._rebuild()
                return True
            connection = self.connection()
            connection.set_progress_handler(lambda: int(cancel.is_set()), 1000)
            try:
                # No full VACUUM or automatic format conversion. Older caches
                # reuse free pages; INCREMENTAL caches release a bounded slice.
                connection.execute("PRAGMA incremental_vacuum(1024)").fetchall()
            except sqlite3.DatabaseError:
                if not cancel.is_set():
                    raise
            finally:
                connection.set_progress_handler(None, 0)
            return False

    def _replace_outdated(self) -> None:
        """Delete a verified older-layout cache and start an empty current one.

        Unlike corruption there is nothing to inspect, so the derived files are
        removed instead of kept beside the new cache.
        """
        self.close()
        try:
            identities = self._verified_cache_files()
            for path, expected in identities.items():
                actual = path.lstat()
                if (actual.st_dev, actual.st_ino, actual.st_uid, actual.st_nlink) != (
                    expected.st_dev, expected.st_ino, expected.st_uid, expected.st_nlink,
                ):
                    raise StorageError("repository_cache_identity_invalid")
                path.unlink()
            _fsync_directory(self.data_directory)
            super().initialize()
            self._unavailable = False
            self._cache_revision += 1
            logger.info("Repository cache format upgraded; generations will be rebuilt")
        except (OSError, sqlite3.DatabaseError, StorageError) as error:
            self._unavailable = True
            logger.warning(
                "Repository cache upgrade unavailable error_class=%s", type(error).__name__
            )

    def _verified_cache_files(self) -> dict[Path, os.stat_result]:
        paths = [self.path, *(self.path.with_name(self.name + suffix) for suffix in ("-wal", "-shm"))]
        # Validate all existing targets before touching any of them. Permission,
        # symlink and hardlink failures do not authorize replacing a path.
        identities: dict[Path, os.stat_result] = {}
        for path in paths:
            if path.exists() or path.is_symlink():
                _verify_private_database(path)
                metadata = path.lstat()
                if metadata.st_nlink != 1:
                    raise StorageError("repository_cache_identity_invalid")
                identities[path] = metadata
        return identities

    def _rebuild(self) -> None:
        """Preserve a damaged private cache and start an empty derived store."""
        self._cache_revision += 1
        self._unavailable = True
        self._rebuild_pending = True
        self.close()
        try:
            token = uuid.uuid4().hex
            identities = self._verified_cache_files()
            for path, expected in identities.items():
                actual = path.lstat()
                if (actual.st_dev, actual.st_ino, actual.st_uid, actual.st_mode, actual.st_nlink) != (
                    expected.st_dev, expected.st_ino, expected.st_uid, expected.st_mode, expected.st_nlink,
                ):
                    raise StorageError("repository_cache_identity_invalid")
                os.replace(path, path.with_name(path.name + ".invalid-" + token))
            _fsync_directory(self.data_directory)
            super().initialize()
            self._unavailable = False
            self._rebuild_pending = False
            logger.warning("Repository cache discarded and scheduled for generation rebuild")
        except (OSError, sqlite3.DatabaseError, StorageError):
            logger.exception("Repository cache remains unavailable; authoritative storage is unchanged")


def _repository_corruption(error: BaseException) -> bool:
    if isinstance(error, sqlite3.DatabaseError):
        return (getattr(error, "sqlite_errorcode", 0) & 0xff) in {sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB}
    return isinstance(error, StorageError) and str(error) in {
        "database_corrupt", "foreign_key_violation", "repository_cache_schema_invalid",
    }


class LogsDatabase(AuxiliaryDatabase):
    """The bounded JSONL log index with its own schema revisions."""

    def __init__(self, data_directory: Path) -> None:
        super().__init__(
            data_directory,
            name=LOGS_DATABASE_NAME,
            schema_sql=LOGS_SCHEMA_SQL,
            schema_version=LOGS_SCHEMA_VERSION,
            migrations={1: LOGS_V1_TO_V2_MIGRATION_SQL},
        )

    def _migration_for(
        self, connection: sqlite3.Connection, revision: int
    ) -> str | None:
        migration = super()._migration_for(connection, revision)
        if revision != 1:
            return migration
        columns = {
            str(row[1])
            for row in connection.execute("PRAGMA table_info(log_segments)")
        }
        if "chain_sha256" in columns and "content_sha256" not in columns:
            return LOGS_V1_CHAIN_TO_V2_MIGRATION_SQL
        return migration


class PersistenceLayout:
    """Own all non-state databases and one-time vertical data extraction."""

    def __init__(
        self, data_directory: Path, *, json_blobs: JsonBlobStore
    ) -> None:
        self.data_directory = data_directory
        self.json_blobs = json_blobs
        self.repository = RepositoryDatabase(data_directory)
        self.thread_history = AuxiliaryDatabase(
            data_directory,
            name=THREAD_HISTORY_DATABASE_NAME,
            schema_sql=THREAD_HISTORY_SCHEMA_SQL,
        )
        self.logs = LogsDatabase(data_directory)
        self.thread_history_store: ThreadHistoryStore | None = None
        self.runtime_logs: RuntimeLogStore | None = None

    def initialize(self, state: StateDatabase) -> None:
        with startup_phase("storage.repository_extraction"):
            _extract_repository_database(state, self.repository.path)
        with startup_phase("storage.snapshot_externalization"):
            _externalize_state_snapshots(state, self.json_blobs)
        with startup_phase("storage.schema_migration"):
            _migrate_state_schema(state)
        with startup_phase("storage.compaction"):
            _retry_state_compaction(state)
        initialized: list[AuxiliaryDatabase] = []
        try:
            for database in (
                self.repository,
                self.thread_history,
                self.logs,
            ):
                with startup_phase(f"storage.{database.name}"):
                    database.initialize()
                initialized.append(database)
            self.thread_history_store = ThreadHistoryStore(
                self.data_directory, self.thread_history
            )
            self.runtime_logs = RuntimeLogStore(
                self.data_directory, self.logs
            )
            with startup_phase("storage.history_projection"):
                self.thread_history_store.catch_up(state)
        except Exception:
            self.thread_history_store = None
            self.runtime_logs = None
            for database in reversed(initialized):
                database.close()
            raise

    def close(self) -> None:
        self.thread_history_store = None
        self.runtime_logs = None
        for database in (
            self.logs,
            self.thread_history,
            self.repository,
        ):
            database.close()

    def garbage_collect_blobs(
        self, state: StateDatabase, *, cancel: threading.Event | None = None,
    ) -> int:
        return collect_unreferenced_blobs(state, self.json_blobs, cancel=cancel)



def migrate_legacy_state_database(data_directory: Path) -> None:
    """Move the legacy single-database file after checkpointing its WAL."""

    legacy = data_directory / LEGACY_STATE_DATABASE_NAME
    state = data_directory / STATE_DATABASE_NAME
    if state.exists():
        if legacy.exists():
            raise StorageError("storage_layout_conflict")
        return
    if not legacy.exists():
        return
    _verify_private_database(legacy)
    connection = sqlite3.connect(legacy)
    try:
        connection.execute("PRAGMA busy_timeout = 5000")
        checkpoint = connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if checkpoint is None or int(checkpoint[0]) != 0:
            raise StorageError("state_checkpoint_failed")
        if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise StorageError("database_corrupt")
        if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise StorageError("foreign_key_violation")
    finally:
        connection.close()
    os.replace(legacy, state)
    _fsync_directory(data_directory)
    for suffix in ("-wal", "-shm"):
        sidecar = data_directory / f"{LEGACY_STATE_DATABASE_NAME}{suffix}"
        if sidecar.exists() and not sidecar.is_symlink():
            sidecar.unlink()


def _extract_repository_database(
    state: StateDatabase,
    repository_path: Path,
) -> None:
    state_connection = state.connection()
    if "repository_snapshots" not in _table_names(state_connection):
        return
    row = state_connection.execute(
        "SELECT COUNT(*) FROM repository_snapshots"
    ).fetchone()
    if row is None or int(row[0]) == 0:
        return

    temporary = repository_path.with_name(repository_path.name + ".migrating")
    if temporary.exists():
        _verify_private_database(temporary)
        temporary.unlink()
    _prepare_private_database(temporary)
    target = sqlite3.connect(temporary)
    try:
        target.execute("PRAGMA foreign_keys = ON")
        target.execute("PRAGMA journal_mode = DELETE")
        target.execute("PRAGMA busy_timeout = 5000")
        target.executescript(REPOSITORY_SCHEMA_SQL)
        target.execute(f"PRAGMA user_version = {REPOSITORY_CACHE_VERSION}")
        target.execute("ATTACH DATABASE ? AS legacy_state", (str(repository_path.parent / STATE_DATABASE_NAME),))
        with target:
            for table in _REPOSITORY_TABLES:
                if table == "repository_snapshots":
                    target.execute(
                        """
                        INSERT INTO main.repository_snapshots
                        SELECT creation_seq, id, repository_id, workspace_root,
                               workspace_dev, workspace_inode, workspace_uid,
                               inventory_generation, index_generation,
                               inventory_snapshot_id, inventory_snapshot_hash,
                               index_snapshot_id, index_snapshot_hash,
                               repository_map_json, grammar_versions_json,
                               CASE WHEN complete = 1
                                          AND repository_map_json IS NOT NULL
                                    THEN status ELSE 'incomplete' END,
                               CASE WHEN complete = 1
                                          AND repository_map_json IS NOT NULL
                                    THEN 1 ELSE 0 END,
                               created_at
                        FROM legacy_state.repository_snapshots
                        """
                    )
                    continue
                target.execute(
                    f"INSERT INTO main.{table} SELECT * FROM legacy_state.{table}"
                )
            columns = ", ".join(_REPOSITORY_FTS_COLUMNS)
            source_columns = ", ".join(f"fts.{column}" for column in _REPOSITORY_FTS_COLUMNS)
            # Re-key each generation's rows into its snapshot's rowid range.
            target.execute(
                f"INSERT INTO main.repository_fts (rowid, {columns}) "
                f"SELECT (snapshot.creation_seq << {REPOSITORY_FTS_ROWID_SHIFT}) "
                "+ ROW_NUMBER() OVER (PARTITION BY fts.index_snapshot_id ORDER BY fts.rowid), "
                f"{source_columns} "
                "FROM legacy_state.repository_fts AS fts "
                "JOIN legacy_state.repository_index_generations AS generation "
                "ON generation.id = fts.index_snapshot_id "
                "JOIN legacy_state.repository_snapshots AS snapshot "
                "ON snapshot.id = generation.repository_snapshot_id"
            )
            prune_repository_generations(target)
        target.execute("DETACH DATABASE legacy_state")
        _verify_connection(target)
        target.commit()
    except Exception:
        target.close()
        if temporary.exists():
            temporary.unlink()
        raise
    else:
        target.close()
    temporary.chmod(0o600)
    _fsync_file(temporary)
    os.replace(temporary, repository_path)
    _fsync_directory(repository_path.parent)

    marker = repository_path.parent / STATE_COMPACTION_MARKER_NAME
    _write_empty_marker(marker)


def _externalize_state_snapshots(
    state: StateDatabase,
    blobs: JsonBlobStore,
) -> None:
    if state.data_directory is None:
        raise StorageError("storage is not initialized")
    changed = False
    for table, kind in (
        ("context_snapshots", "context-snapshot"),
        ("step_resolution_snapshots", "step-resolution"),
    ):
        connection = state.connection()
        if table not in _table_names(connection):
            continue
        # Revoked snapshots deliberately contain an inline redaction. Turning
        # that value back into a blob makes memory cleanup rewrite it on every
        # restart and needlessly schedules both compaction and blob collection.
        # Older schemas reach this migration before adding memory_revoked.
        has_revocation = any(
            row[1] == "memory_revoked"
            for row in connection.execute(f"PRAGMA table_info({table})")
        )
        active_only = "memory_revoked = 0" if has_revocation else ""
        # Keep reference validation on restart, but avoid an ID-sized allocation
        # and one extra SELECT per historical snapshot. Updates only replace the
        # payload; they do not change the key used by this cursor.
        cursor = connection.execute(
            f"SELECT id, snapshot_json FROM {table}"
            + (f" WHERE {active_only}" if active_only else "")
        )
        try:
            while rows := cursor.fetchmany(256):
                for row in rows:
                    identifier, stored = str(row[0]), str(row[1])
                    reference = JsonBlobReference.from_json(stored)
                    if reference is not None:
                        if reference.kind != kind and (kind, reference.kind) not in {
                            ("context-snapshot", "context-snapshot-v2"),
                            ("step-resolution", "step-resolution-v2"),
                        }:
                            raise StorageError("snapshot_blob_reference_invalid")
                        continue
                    replacement = blobs.put_json(kind, stored)
                    with state.transaction() as write_connection:
                        updated = write_connection.execute(
                            f"UPDATE {table} SET snapshot_json = ? "
                            "WHERE id = ? AND snapshot_json = ?"
                            + (f" AND {active_only}" if active_only else ""),
                            (replacement, identifier, stored),
                        )
                        if updated.rowcount == 1:
                            changed = True
        finally:
            cursor.close()
    if changed:
        _write_empty_marker(
            state.data_directory / STATE_COMPACTION_MARKER_NAME
        )


def _migrate_state_schema(state: StateDatabase) -> None:
    revision = int(state.connection().execute("PRAGMA user_version").fetchone()[0])
    if revision == SCHEMA_VERSION:
        return
    if revision not in {
        V5_SCHEMA_VERSION,
        V6_SCHEMA_VERSION,
        V7_SCHEMA_VERSION,
        V8_SCHEMA_VERSION,
        V9_SCHEMA_VERSION,
        V10_SCHEMA_VERSION,
        V11_SCHEMA_VERSION,
        V12_SCHEMA_VERSION,
        V13_SCHEMA_VERSION,
        V14_SCHEMA_VERSION,
        V15_SCHEMA_VERSION,
        V16_SCHEMA_VERSION,
        V17_SCHEMA_VERSION,
        V18_SCHEMA_VERSION,
        V19_SCHEMA_VERSION,
        V20_SCHEMA_VERSION,
        V21_SCHEMA_VERSION,
        V22_SCHEMA_VERSION,
        V23_SCHEMA_VERSION,
        V24_SCHEMA_VERSION,
        V25_SCHEMA_VERSION,
        V26_SCHEMA_VERSION,
        V27_SCHEMA_VERSION,
        V28_SCHEMA_VERSION,
        V29_SCHEMA_VERSION,
        V30_SCHEMA_VERSION,
        V31_SCHEMA_VERSION,
        V32_SCHEMA_VERSION,
        V33_SCHEMA_VERSION,
        V34_SCHEMA_VERSION,
        V35_SCHEMA_VERSION,
        V36_SCHEMA_VERSION,
        37,
        38,
        39,
        40,
        41,
        42,
        43,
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
    }:
        raise StorageError("schema_revision_unsupported")
    try:
        with state.lock:
            connection = state.connection()
            if revision < V15_SCHEMA_VERSION:
                migration = ""
                if revision < V8_SCHEMA_VERSION:
                    migration += V7_TO_V8_MIGRATION_SQL
                if revision <= V8_SCHEMA_VERSION:
                    migration += V8_TO_V9_MIGRATION_SQL
                elif revision == V9_SCHEMA_VERSION:
                    migration += V9_TO_V10_MIGRATION_SQL
                if revision == V5_SCHEMA_VERSION:
                    migration = V5_TO_V6_MIGRATION_SQL + V6_TO_V7_MIGRATION_SQL + migration
                elif revision == V6_SCHEMA_VERSION:
                    migration = V6_TO_V7_MIGRATION_SQL + migration
                if revision <= V10_SCHEMA_VERSION:
                    migration += V10_TO_V11_MIGRATION_SQL
                if revision <= V11_SCHEMA_VERSION:
                    migration += V11_TO_V12_MIGRATION_SQL
                if revision <= V12_SCHEMA_VERSION:
                    migration += V12_TO_V13_MIGRATION_SQL
                if revision <= V13_SCHEMA_VERSION:
                    migration += V13_TO_V14_MIGRATION_SQL
                connection.execute("PRAGMA foreign_keys = OFF")
                connection.executescript(
                    "BEGIN IMMEDIATE;\n"
                    + migration
                    + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                )
                connection.execute("PRAGMA foreign_keys = ON")
                from eidos_runtime.db.planning_migration import migrate_planning
                migrate_planning(connection, PLANNING_SCHEMA_SQL)
            if revision < V16_SCHEMA_VERSION:
                from eidos_runtime.db.collaboration_migration import migrate_collaboration
                migrate_collaboration(connection)
            if revision < V17_SCHEMA_VERSION or (
                "memory_scopes" in _table_names(connection)
                and "agent_message_receipts" not in _table_names(connection)
            ):
                from eidos_runtime.db.gate_refinements_migration import migrate_gate_refinements
                migrate_gate_refinements(connection)
            if revision < V18_SCHEMA_VERSION or connection.execute("PRAGMA user_version").fetchone()[0] == V17_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory
                migrate_memory(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V18_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory_use
                migrate_memory_use(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V19_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory_history
                migrate_memory_history(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V20_SCHEMA_VERSION:
                from eidos_runtime.db.agent_roles_migration import migrate_agent_roles
                migrate_agent_roles(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V21_SCHEMA_VERSION:
                from eidos_runtime.db.model_replay_migration import migrate_model_replay
                migrate_model_replay(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V22_SCHEMA_VERSION:
                from eidos_runtime.db.projectless_migration import migrate_projectless_workspaces
                migrate_projectless_workspaces(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V23_SCHEMA_VERSION:
                from eidos_runtime.db.run_termination_migration import migrate_run_termination
                migrate_run_termination(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V24_SCHEMA_VERSION:
                from eidos_runtime.db.sidebar_migration import migrate_sidebar_pins
                migrate_sidebar_pins(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V25_SCHEMA_VERSION:
                from eidos_runtime.db.session_fork_migration import migrate_session_forks
                migrate_session_forks(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V26_SCHEMA_VERSION:
                from eidos_runtime.db.session_fork_migration import migrate_session_fork_titles
                migrate_session_fork_titles(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V27_SCHEMA_VERSION:
                from eidos_runtime.db.automation_migration import migrate_automations
                migrate_automations(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V28_SCHEMA_VERSION:
                from eidos_runtime.db.custom_agents_migration import migrate_custom_agents
                migrate_custom_agents(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V29_SCHEMA_VERSION:
                from eidos_runtime.db.channel_migration import migrate_channels
                migrate_channels(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V30_SCHEMA_VERSION:
                from eidos_runtime.db.model_retry_migration import migrate_model_retries
                migrate_model_retries(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V31_SCHEMA_VERSION:
                from eidos_runtime.db.context_query_migration import migrate_context_query_index
                migrate_context_query_index(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V32_SCHEMA_VERSION:
                from eidos_runtime.db.search_migration import migrate_search
                migrate_search(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V33_SCHEMA_VERSION:
                from eidos_runtime.db.web_search_migration import migrate_web_search
                migrate_web_search(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V34_SCHEMA_VERSION:
                from eidos_runtime.db.shell_environment_migration import migrate_shell_environment
                migrate_shell_environment(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V35_SCHEMA_VERSION:
                from eidos_runtime.db.hooks_migration import migrate_hooks
                migrate_hooks(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V36_SCHEMA_VERSION:
                from eidos_runtime.db.plugin_versions_migration import migrate_plugin_versions
                migrate_plugin_versions(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 37:
                from eidos_runtime.db.mcp_connections_migration import migrate_mcp_connections
                migrate_mcp_connections(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 38:
                from eidos_runtime.db.hook_lifecycle_migration import migrate_hook_lifecycle
                migrate_hook_lifecycle(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 39:
                from eidos_runtime.memory.document_schema import reset_document_memory
                reset_document_memory(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 40:
                from eidos_runtime.memory.revocation_migration import migrate_memory_source_revocation
                migrate_memory_source_revocation(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 41:
                from eidos_runtime.memory.remove_temporary_migration import migrate_remove_temporary_memory
                migrate_remove_temporary_memory(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 42:
                from eidos_runtime.memory.flow_migration import migrate_memory_flow
                migrate_memory_flow(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == 43:
                from eidos_runtime.db.personalization_migration import migrate_personalization
                migrate_personalization(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V44_SCHEMA_VERSION:
                from eidos_runtime.db.project_workspaces_migration import migrate_project_workspaces
                migrate_project_workspaces(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V45_SCHEMA_VERSION:
                from eidos_runtime.db.project_binding_migration import migrate_project_bindings
                migrate_project_bindings(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V46_SCHEMA_VERSION:
                from eidos_runtime.db.worktree_git_identity_migration import migrate_worktree_git_identity
                migrate_worktree_git_identity(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V47_SCHEMA_VERSION:
                from eidos_runtime.db.browser_grants_migration import migrate_browser_grants
                migrate_browser_grants(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V48_SCHEMA_VERSION:
                from eidos_runtime.db.event_query_migration import migrate_event_query_indexes
                migrate_event_query_indexes(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V49_SCHEMA_VERSION:
                from eidos_runtime.db.browser_extension_migration import migrate_browser_extension
                migrate_browser_extension(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V50_SCHEMA_VERSION:
                from eidos_runtime.db.goal_migration import migrate_goals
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
    except sqlite3.Error as error:
        try:
            state.connection().rollback()
            state.connection().execute("PRAGMA foreign_keys = ON")
        except sqlite3.Error:
            pass
        raise StorageError("schema_migration_failed") from error
    if state.data_directory is None:
        raise StorageError("storage is not initialized")
    _write_empty_marker(state.data_directory / STATE_COMPACTION_MARKER_NAME)


def prune_repository_generations(connection: sqlite3.Connection) -> None:
    """Keep each workspace's latest candidate and latest complete generation.

    Every delete targets one dropped snapshot through a primary-key prefix or
    its FTS rowid range, so the cost follows the dropped data, not the cache.
    """

    rows = connection.execute(
        """
        SELECT id, creation_seq, complete,
               repository_id, workspace_root, workspace_dev, workspace_inode,
               workspace_uid
        FROM repository_snapshots
        ORDER BY creation_seq DESC
        """
    ).fetchall()
    latest: set[tuple[object, ...]] = set()
    latest_complete: set[tuple[object, ...]] = set()
    dropped: list[tuple[str, int]] = []
    for row in rows:
        workspace = tuple(row[3:8])
        keep = False
        if workspace not in latest:
            latest.add(workspace)
            keep = True
        if row[2] == 1 and workspace not in latest_complete:
            latest_complete.add(workspace)
            keep = True
        if not keep:
            dropped.append((str(row[0]), int(row[1])))
    for snapshot_id, creation_seq in dropped:
        start, end = repository_fts_rowid_range(creation_seq)
        connection.execute(
            "DELETE FROM repository_fts WHERE rowid >= ? AND rowid < ?", (start, end)
        )
        generations = [
            str(row[0])
            for row in connection.execute(
                "SELECT id FROM repository_index_generations WHERE repository_snapshot_id = ?",
                (snapshot_id,),
            )
        ]
        connection.execute(
            "DELETE FROM repository_diagnostics WHERE repository_snapshot_id = ?",
            (snapshot_id,),
        )
        for generation_id in generations:
            for table in (
                "repository_parsed_files",
                "repository_symbols",
                "repository_imports",
                "repository_references",
                "repository_chunks",
            ):
                connection.execute(
                    f"DELETE FROM {table} WHERE repository_index_generation_id = ?",
                    (generation_id,),
                )
        connection.execute(
            "DELETE FROM repository_index_generations WHERE repository_snapshot_id = ?",
            (snapshot_id,),
        )
        for table in ("repository_files", "repository_directories"):
            connection.execute(
                f"DELETE FROM {table} WHERE repository_snapshot_id = ?", (snapshot_id,)
            )
        connection.execute("DELETE FROM repository_snapshots WHERE id = ?", (snapshot_id,))


def _prepare_private_database(path: Path) -> None:
    if path.is_symlink():
        raise StorageError("database must not be a symlink")
    if not path.exists():
        descriptor = local_files.open_file(
            path,
            os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        os.close(descriptor)
    _verify_private_database(path)


def _prepare_private_directory(path: Path) -> None:
    if path.is_symlink():
        raise StorageError("data directory must not be a symlink")
    if not path.exists():
        path.mkdir(mode=0o700, parents=True)
    metadata = path.stat()
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or not local_files.has_private_access(path, metadata, 0o700)
    ):
        raise StorageError("data directory owner or mode is invalid")


def _verify_private_database(path: Path) -> None:
    if path.is_symlink():
        raise StorageError("database must not be a symlink")
    metadata = path.stat()
    if not stat.S_ISREG(metadata.st_mode):
        raise StorageError("database must be a regular file")
    if not local_files.has_private_access(path, metadata, 0o600):
        raise StorageError("database owner or mode is invalid")


def _retry_state_compaction(state: StateDatabase) -> None:
    if state.data_directory is None:
        raise StorageError("storage is not initialized")
    marker = state.data_directory / STATE_COMPACTION_MARKER_NAME
    if not marker.exists():
        return
    if marker.is_symlink():
        raise StorageError("state_security_invalid")
    metadata = marker.stat()
    if (
        not stat.S_ISREG(metadata.st_mode)
        or not local_files.has_private_access(marker, metadata, 0o600)
    ):
        raise StorageError("state_security_invalid")
    try:
        with state.lock:
            state.connection().execute("VACUUM")
    except sqlite3.Error:
        return
    marker.unlink()
    _fsync_directory(state.data_directory)


def _write_empty_marker(path: Path) -> None:
    if path.exists():
        if path.is_symlink():
            raise StorageError("state_security_invalid")
        return
    descriptor = local_files.open_file(
        path,
        os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0),
        0o600,
    )
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    _fsync_directory(path.parent)


def _table_names(connection: sqlite3.Connection) -> set[str]:
    return {
        str(row[0])
        for row in connection.execute(
            "SELECT name FROM sqlite_master "
            "WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
    }


def _verify_connection(connection: sqlite3.Connection) -> None:
    if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise StorageError("database_corrupt")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise StorageError("foreign_key_violation")


def _fsync_file(path: Path) -> None:
    descriptor = local_files.open_file(path, os.O_RDWR if local_files.WINDOWS else os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _fsync_directory(path: Path) -> None:
    local_files.sync_directory(path)


__all__ = [
    "AuxiliaryDatabase",
    "LEGACY_STATE_DATABASE_NAME",
    "LOGS_DATABASE_NAME",
    "LOGS_SCHEMA_VERSION",
    "LogsDatabase",
    "PersistenceLayout",
    "REPOSITORY_CACHE_VERSION",
    "REPOSITORY_DATABASE_NAME",
    "RepositoryDatabase",
    "STATE_DATABASE_NAME",
    "THREAD_HISTORY_DATABASE_NAME",
    "migrate_legacy_state_database",
    "prune_repository_generations",
    "repository_fts_rowid_range",
]


def collect_unreferenced_blobs(
    state: StateDatabase, blobs: JsonBlobStore, *, cancel: threading.Event | None = None,
) -> int:
    """Delete Blobs no committed State row references.

    The State lock is held only while the reference snapshot is opened. Reading
    tens of thousands of references and manifests happens on a read-only WAL
    snapshot, so Session reads and Run writes continue during collection. Blobs
    written after the collection starts are pinned by the store.
    """

    with blobs.collection() as collection:
        with state.read_snapshot_after_writers() as connection:
            references = iter_blob_references(connection)
            try:
                retained = collection.mark(references, cancel=cancel)
            finally:
                references.close()
        if retained is None:
            return 0
        return collection.sweep(retained, cancel=cancel)


def iter_blob_references(connection: sqlite3.Connection) -> Iterator[str]:
    """Stream references while the collector owns both state and Blob locks."""
    tables = _table_names(connection)
    queries = [
        f"SELECT snapshot_json FROM {table}"
        for table in ("context_snapshots", "step_resolution_snapshots", "input_references", "run_agent_catalogs")
        if table in tables
    ]
    if "session_history_entries" in tables:
        queries.append("SELECT record_json FROM session_history_entries")
        queries.append("SELECT blob_ref FROM session_history_resources")
    if "manual_mcp_servers" in tables:
        queries.append("SELECT env_blob_ref FROM manual_mcp_servers")
    if "tool_calls" in tables:
        queries.append(
            "SELECT json_extract(model_result_json, '$.modelContentSnapshot') "
            "FROM tool_calls WHERE json_valid(model_result_json) "
            "AND json_type(model_result_json, '$.modelContentSnapshot') = 'text'"
        )
    if "model_attempts" in tables and "response_replay_json" in {
        row[1] for row in connection.execute("PRAGMA table_info(model_attempts)")
    }:
        queries.append(
            "SELECT response_replay_json FROM model_attempts WHERE response_replay_json IS NOT NULL"
        )
    for query in queries:
        cursor = connection.execute(query)
        try:
            yield from (str(row[0]) for row in cursor)
        finally:
            cursor.close()
