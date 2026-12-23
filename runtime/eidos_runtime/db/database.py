from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import threading
import time
from typing import Callable, Generic, Iterator, TypeVar
from typing import TYPE_CHECKING

from eidos_runtime.domain.project_workspace import DirectoryIdentity

if TYPE_CHECKING:
    from eidos_runtime.memory.service import MemoryService

from eidos_runtime.db.errors import (
    OperationConflictError,
    OperationFailedError,
    OperationInProgressError,
    StorageError,
)
from eidos_runtime.db.layout import (
    STATE_DATABASE_NAME,
    migrate_legacy_state_database,
)
from eidos_runtime.db.schema import (
    LEGACY_SCHEMA_VERSION,
    SCHEMA_SQL,
    SCHEMA_VERSION,
    V52_SCHEMA_VERSION,
    V53_SCHEMA_VERSION,
    V54_SCHEMA_VERSION,
    V55_SCHEMA_VERSION,
    V56_SCHEMA_VERSION,
    V57_SCHEMA_VERSION, V58_SCHEMA_VERSION, V59_SCHEMA_VERSION, V60_SCHEMA_VERSION, V61_SCHEMA_VERSION, V62_SCHEMA_VERSION,
    V5_SCHEMA_VERSION,
    V6_SCHEMA_VERSION,
    V7_SCHEMA_VERSION,
    V8_SCHEMA_VERSION,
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
    V46_SCHEMA_VERSION,
    V47_SCHEMA_VERSION,
    V48_SCHEMA_VERSION,
    V49_SCHEMA_VERSION,
    V50_SCHEMA_VERSION,
    V51_SCHEMA_VERSION,
    PLANNING_SCHEMA_SQL,
    V13_TO_V14_MIGRATION_SQL,
    V12_TO_V13_MIGRATION_SQL,
    V11_TO_V12_MIGRATION_SQL,
    V9_SCHEMA_VERSION,
    V1_TO_V2_MIGRATION_SQL,
    V2_TO_V3_MIGRATION_SQL,
    V3_TO_V4_MIGRATION_SQL,
    V4_TO_V5_MIGRATION_SQL,
    V10_TO_V11_MIGRATION_SQL,
    V9_TO_V10_MIGRATION_SQL,
)
from eidos_runtime.runtime.fault_injection import hit_fault
from eidos_runtime.db.connection_access import MonitoredRLock, ReadConnectionPool
from eidos_runtime.db.json_blobs import JsonBlobStore


DATABASE_NAME = STATE_DATABASE_NAME
LOCK_NAME = "runtime.lock"
RESERVE_NAME = "emergency.reserve"
RESERVE_BYTES = 1024 * 1024
INTEGRITY_STAMP_NAME = "integrity.stamp"
FULL_INTEGRITY_INTERVAL_SECONDS = 7 * 24 * 60 * 60

T = TypeVar("T")


def managed_worktree_root_for(data_directory: Path) -> Path:
    return data_directory / (
        ".eidos-worktrees"
        if data_directory.name == ".eidos"
        else f"{data_directory.name}-worktrees"
    )


@dataclass(frozen=True)
class CommittedMutation(Generic[T]):
    value: T
    events: tuple[dict[str, object], ...]

    @property
    def event_ids(self) -> tuple[int, ...]:
        return tuple(
            event_id
            for event in self.events
            if isinstance(
                event_id := event.get("eventId"), int
            )
            and not isinstance(event_id, bool)
        )


@dataclass(frozen=True)
class WorkspaceIdentity:
    path: Path
    device: int
    inode: int
    owner: int
    git_dir: Path | None = None
    git_common_dir: Path | None = None
    git_dir_identity: DirectoryIdentity | None = None
    git_common_identity: DirectoryIdentity | None = None
    root_id: str = field(default="", compare=False)
    additional_roots: tuple[WorkspaceIdentity, ...] = ()


class Database:
    def __init__(self, data_directory: Path | None = None) -> None:
        self.data_directory = data_directory
        self._connection: sqlite3.Connection | None = None
        self._read_scope = threading.local()
        self.lock = MonitoredRLock(name="state", bypass=self._in_read_scope)
        self.lock.reporting = False
        self._read_pool: ReadConnectionPool | None = None
        self._lock_descriptor: int | None = None
        self.health_state = "starting"
        self.health_code: str | None = None
        self._json_blobs: JsonBlobStore | None = None
        self._memory: MemoryService | None = None

    def initialize(self) -> None:
        with self.lock:
            if self._connection is not None or self.health_state != "starting":
                raise StorageError("storage is already initialized")
            try:
                self._initialize()
            except (OSError, sqlite3.Error, StorageError) as error:
                self.mark_failed(error)

    def _initialize(self) -> None:
        data_directory = self.data_directory or _default_data_directory()
        if not data_directory.is_absolute():
            raise StorageError("data_directory_invalid")
        _prepare_private_directory(data_directory)
        data_directory = data_directory.resolve()
        self.data_directory = data_directory
        self._lock_descriptor = _acquire_state_lock(data_directory / LOCK_NAME)
        _prepare_reserve(data_directory / RESERVE_NAME)
        migrate_legacy_state_database(data_directory)
        database_path = data_directory / DATABASE_NAME
        _prepare_private_database(database_path)

        connection = sqlite3.connect(database_path, check_same_thread=False)
        try:
            connection.row_factory = sqlite3.Row
            tables = _table_names(connection)
            revision = connection.execute("PRAGMA user_version").fetchone()[0]
            if (
                tables
                and revision not in {
                    LEGACY_SCHEMA_VERSION,
                    2,
                    3,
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
                    44,
                    45,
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
                    V59_SCHEMA_VERSION,
                    V60_SCHEMA_VERSION, V61_SCHEMA_VERSION, V62_SCHEMA_VERSION,
                    SCHEMA_VERSION,
                    4,
                }
            ) or (
                not tables and revision != 0
            ):
                raise StorageError("schema_revision_unsupported")

            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA journal_mode = WAL")
            connection.execute("PRAGMA busy_timeout = 5000")
            _verify_pragmas(connection)
            if not tables:
                connection.executescript(
                    "BEGIN IMMEDIATE;\n"
                    + SCHEMA_SQL
                    + f"\nPRAGMA user_version = {SCHEMA_VERSION};\nCOMMIT;"
                )
            elif revision in {LEGACY_SCHEMA_VERSION, 2, 3, 4}:
                try:
                    migrations = ""
                    if revision == LEGACY_SCHEMA_VERSION:
                        migrations += V1_TO_V2_MIGRATION_SQL
                    if revision in {LEGACY_SCHEMA_VERSION, 2}:
                        migrations += V2_TO_V3_MIGRATION_SQL
                    if revision in {LEGACY_SCHEMA_VERSION, 2, 3}:
                        migrations += V3_TO_V4_MIGRATION_SQL
                    migrations += V4_TO_V5_MIGRATION_SQL
                    connection.execute("PRAGMA foreign_keys = OFF")
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n"
                        + migrations
                        + "\nPRAGMA user_version = 5;\nCOMMIT;"
                    )
                    connection.execute("PRAGMA foreign_keys = ON")
                except sqlite3.Error as error:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    connection.execute("PRAGMA foreign_keys = ON")
                    raise StorageError("schema_migration_failed") from error
            elif revision == V9_SCHEMA_VERSION:
                try:
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n"
                        + V9_TO_V10_MIGRATION_SQL
                        + V10_TO_V11_MIGRATION_SQL
                        + V11_TO_V12_MIGRATION_SQL
                        + V12_TO_V13_MIGRATION_SQL
                        + V13_TO_V14_MIGRATION_SQL
                        + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                    )
                except sqlite3.Error as error:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    raise StorageError("schema_migration_failed") from error
            elif revision == V10_SCHEMA_VERSION:
                try:
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n"
                        + V10_TO_V11_MIGRATION_SQL
                        + V11_TO_V12_MIGRATION_SQL
                        + V12_TO_V13_MIGRATION_SQL
                        + V13_TO_V14_MIGRATION_SQL
                        + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                    )
                except sqlite3.Error as error:
                    try:
                        connection.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                    raise StorageError("schema_migration_failed") from error
            if revision == V11_SCHEMA_VERSION:
                try:
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n" + V11_TO_V12_MIGRATION_SQL
                        + V12_TO_V13_MIGRATION_SQL
                        + V13_TO_V14_MIGRATION_SQL
                        + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                    )
                except sqlite3.Error as error:
                    connection.rollback()
                    raise StorageError("schema_migration_failed") from error
            if revision == V12_SCHEMA_VERSION:
                try:
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n" + V12_TO_V13_MIGRATION_SQL
                        + V13_TO_V14_MIGRATION_SQL
                        + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                    )
                except sqlite3.Error as error:
                    connection.rollback()
                    raise StorageError("schema_migration_failed") from error
            if revision == V13_SCHEMA_VERSION:
                try:
                    connection.executescript(
                        "BEGIN IMMEDIATE;\n" + V13_TO_V14_MIGRATION_SQL
                        + f"\nPRAGMA user_version = {V14_SCHEMA_VERSION};\nCOMMIT;"
                    )
                except sqlite3.Error as error:
                    connection.rollback()
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V14_SCHEMA_VERSION:
                from eidos_runtime.db.planning_migration import migrate_planning
                try:
                    migrate_planning(connection, PLANNING_SCHEMA_SQL)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V15_SCHEMA_VERSION:
                from eidos_runtime.db.collaboration_migration import migrate_collaboration
                try:
                    migrate_collaboration(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if (
                connection.execute("PRAGMA user_version").fetchone()[0] in {V17_SCHEMA_VERSION, V18_SCHEMA_VERSION}
                and "memory_scopes" in _table_names(connection)
                and "agent_message_receipts" not in _table_names(connection)
            ):
                from eidos_runtime.db.gate_refinements_migration import migrate_gate_refinements
                try:
                    migrate_gate_refinements(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V16_SCHEMA_VERSION:
                from eidos_runtime.db.gate_refinements_migration import migrate_gate_refinements
                try:
                    migrate_gate_refinements(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V17_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory
                try:
                    migrate_memory(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V18_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory_use
                try:
                    migrate_memory_use(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V19_SCHEMA_VERSION:
                from eidos_runtime.memory.schema import migrate_memory_history
                try:
                    migrate_memory_history(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V20_SCHEMA_VERSION:
                from eidos_runtime.db.agent_roles_migration import migrate_agent_roles
                try:
                    migrate_agent_roles(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V21_SCHEMA_VERSION:
                from eidos_runtime.db.model_replay_migration import migrate_model_replay
                try:
                    migrate_model_replay(connection)
                except sqlite3.Error as error:
                    connection.rollback()
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V22_SCHEMA_VERSION:
                from eidos_runtime.db.projectless_migration import migrate_projectless_workspaces
                try:
                    migrate_projectless_workspaces(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V23_SCHEMA_VERSION:
                from eidos_runtime.db.run_termination_migration import migrate_run_termination
                try:
                    migrate_run_termination(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V24_SCHEMA_VERSION:
                from eidos_runtime.db.sidebar_migration import migrate_sidebar_pins
                try:
                    migrate_sidebar_pins(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V25_SCHEMA_VERSION:
                from eidos_runtime.db.session_fork_migration import migrate_session_forks
                try:
                    migrate_session_forks(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V26_SCHEMA_VERSION:
                from eidos_runtime.db.session_fork_migration import migrate_session_fork_titles
                try:
                    migrate_session_fork_titles(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V27_SCHEMA_VERSION:
                from eidos_runtime.db.automation_migration import migrate_automations
                try:
                    migrate_automations(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V28_SCHEMA_VERSION:
                from eidos_runtime.db.custom_agents_migration import migrate_custom_agents
                try:
                    migrate_custom_agents(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V29_SCHEMA_VERSION:
                from eidos_runtime.db.channel_migration import migrate_channels
                migrate_channels(connection)
            if connection.execute("PRAGMA user_version").fetchone()[0] == V30_SCHEMA_VERSION:
                from eidos_runtime.db.model_retry_migration import migrate_model_retries
                try:
                    migrate_model_retries(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V31_SCHEMA_VERSION:
                from eidos_runtime.db.context_query_migration import migrate_context_query_index
                try:
                    migrate_context_query_index(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V32_SCHEMA_VERSION:
                from eidos_runtime.db.search_migration import migrate_search
                try:
                    migrate_search(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V33_SCHEMA_VERSION:
                from eidos_runtime.db.web_search_migration import migrate_web_search
                try:
                    migrate_web_search(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V34_SCHEMA_VERSION:
                from eidos_runtime.db.shell_environment_migration import migrate_shell_environment
                try:
                    migrate_shell_environment(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V35_SCHEMA_VERSION:
                from eidos_runtime.db.hooks_migration import migrate_hooks
                try:
                    migrate_hooks(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V36_SCHEMA_VERSION:
                from eidos_runtime.db.plugin_versions_migration import migrate_plugin_versions
                try:
                    migrate_plugin_versions(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 37:
                from eidos_runtime.db.mcp_connections_migration import migrate_mcp_connections
                try:
                    migrate_mcp_connections(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 38:
                from eidos_runtime.db.hook_lifecycle_migration import migrate_hook_lifecycle
                try:
                    migrate_hook_lifecycle(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 39:
                from eidos_runtime.memory.document_schema import reset_document_memory
                try:
                    reset_document_memory(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 40:
                from eidos_runtime.memory.revocation_migration import migrate_memory_source_revocation
                try:
                    migrate_memory_source_revocation(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 41:
                from eidos_runtime.memory.remove_temporary_migration import migrate_remove_temporary_memory
                try:
                    migrate_remove_temporary_memory(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 42:
                from eidos_runtime.memory.flow_migration import migrate_memory_flow
                try:
                    migrate_memory_flow(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 43:
                from eidos_runtime.db.personalization_migration import migrate_personalization
                try:
                    migrate_personalization(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 44:
                from eidos_runtime.db.project_workspaces_migration import migrate_project_workspaces
                try:
                    migrate_project_workspaces(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 45:
                from eidos_runtime.db.project_binding_migration import migrate_project_bindings
                try:
                    migrate_project_bindings(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == 46:
                from eidos_runtime.db.worktree_git_identity_migration import (
                    migrate_worktree_git_identity,
                )
                try:
                    migrate_worktree_git_identity(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V47_SCHEMA_VERSION:
                from eidos_runtime.db.browser_grants_migration import migrate_browser_grants
                try:
                    migrate_browser_grants(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V48_SCHEMA_VERSION:
                from eidos_runtime.db.event_query_migration import migrate_event_query_indexes
                try:
                    migrate_event_query_indexes(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V49_SCHEMA_VERSION:
                from eidos_runtime.db.browser_extension_migration import migrate_browser_extension
                try:
                    migrate_browser_extension(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V50_SCHEMA_VERSION:
                from eidos_runtime.db.goal_migration import migrate_goals
                try:
                    migrate_goals(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V51_SCHEMA_VERSION:
                from eidos_runtime.db.goal_migration import migrate_goal_composer
                try:
                    migrate_goal_composer(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V52_SCHEMA_VERSION:
                from eidos_runtime.db.shell_display_migration import migrate_shell_display
                try:
                    migrate_shell_display(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V53_SCHEMA_VERSION:
                from eidos_runtime.memory.usage_migration import migrate_memory_usage
                try:
                    migrate_memory_usage(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V54_SCHEMA_VERSION:
                from eidos_runtime.db.agent_workspace_migration import migrate_agent_workspaces
                try:
                    migrate_agent_workspaces(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V55_SCHEMA_VERSION:
                from eidos_runtime.db.team_migration import migrate_teams
                try:
                    migrate_teams(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V56_SCHEMA_VERSION:
                from eidos_runtime.db.guardrails_migration import migrate_guardrails
                try:
                    migrate_guardrails(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V57_SCHEMA_VERSION:
                from eidos_runtime.db.tool_attempt_sandbox_migration import migrate_tool_attempt_sandbox
                try:
                    migrate_tool_attempt_sandbox(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V58_SCHEMA_VERSION:
                from eidos_runtime.db.remote_connections_migration import migrate_remote_connections
                try:
                    migrate_remote_connections(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V59_SCHEMA_VERSION:
                from eidos_runtime.db.background_tasks_migration import migrate_background_tasks
                try:
                    migrate_background_tasks(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V60_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_personal
                try:
                    migrate_personal(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V61_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_personal_turns
                try:
                    migrate_personal_turns(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            if connection.execute("PRAGMA user_version").fetchone()[0] == V62_SCHEMA_VERSION:
                from eidos_runtime.db.personal_migration import migrate_run_activity
                try:
                    migrate_run_activity(connection)
                except sqlite3.Error as error:
                    raise StorageError("schema_migration_failed") from error
            self._verify_startup_integrity(
                connection,
                data_directory / INTEGRITY_STAMP_NAME,
                force_full=revision != SCHEMA_VERSION,
            )
            self._connection = connection
            self._read_pool = ReadConnectionPool(database_path)
            self.health_state = "ready"
            self.health_code = None
        except Exception:
            connection.close()
            raise

    @staticmethod
    def _verify_startup_integrity(
        connection: sqlite3.Connection, stamp: Path, *, force_full: bool,
    ) -> None:
        """Run the full scan only when needed; otherwise a cheap structural check.

        A full ``integrity_check`` is O(database size). It runs for new or
        migrated databases, when the last passing full check is missing, unreadable
        or older than the interval, and whenever ``quick_check`` reports anything.
        """
        if not force_full and _full_check_is_fresh(stamp):
            if connection.execute("PRAGMA quick_check").fetchone()[0] == "ok":
                if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
                    raise StorageError("foreign_key_violation")
                return
        _verify_integrity(connection)
        _write_integrity_stamp(stamp)

    def connection(self) -> sqlite3.Connection:
        scoped = getattr(self._read_scope, "connection", None)
        if scoped is not None:
            return scoped
        if self._connection is None:
            raise StorageError("storage is not initialized")
        return self._connection

    def _in_read_scope(self) -> bool:
        return getattr(self._read_scope, "connection", None) is not None

    @contextmanager
    def read_scope(self) -> Iterator[None]:
        """Serve every State read in this block from one read-only snapshot.

        Inside the block ``connection()`` returns the snapshot connection and
        ``lock`` regions do not wait for the writer, so nested repositories need
        no changes. ``transaction()`` still writes through the shared connection.
        A thread that already holds the writer lock keeps using it, so it still
        reads its own uncommitted changes.
        """

        pool = self._read_pool
        if pool is None or self._in_read_scope() or self.lock.held_by_current_thread():
            yield
            return
        with pool.try_transaction() as connection:
            if connection is None:
                yield
                return
            self._read_scope.connection = connection
            try:
                yield
            finally:
                self._read_scope.connection = None

    @contextmanager
    def _writer_scope(self) -> Iterator[None]:
        scoped = getattr(self._read_scope, "connection", None)
        if scoped is None:
            yield
            return
        self._read_scope.connection = None
        try:
            yield
        finally:
            self._read_scope.connection = scoped

    @property
    def raw_connection(self) -> sqlite3.Connection | None:
        return self._connection

    @property
    def json_blobs(self) -> JsonBlobStore:
        if self.data_directory is None or self._connection is None:
            raise StorageError("storage is not initialized")
        if self._json_blobs is None:
            self._json_blobs = JsonBlobStore(self.data_directory)
        return self._json_blobs

    @property
    def memory(self) -> MemoryService:
        with self.lock:
            if self._memory is None:
                from eidos_runtime.memory.service import MemoryService
                self._memory = MemoryService(self)
            return self._memory

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._writer_scope(), self.lock, self.connection() as connection:
            yield connection
            hit_fault("sqlite_commit_failure")

    @contextmanager
    def read_transaction(self) -> Iterator[sqlite3.Connection]:
        """Read committed state without waiting for the State writer lock.

        Each call is one read-only WAL transaction, so all statements inside it
        observe one snapshot. Use it only for side-effect-free reads; writes and
        reads that must see their own uncommitted changes keep ``transaction``.
        """

        pool = self._read_pool
        if pool is None:
            with self.lock:
                yield self.connection()
            return
        with pool.try_transaction() as connection:
            if connection is None:
                with self.lock:
                    yield self.connection()
                return
            yield connection

    @contextmanager
    def read_snapshot_after_writers(self) -> Iterator[sqlite3.Connection]:
        """Open a read snapshot at a point where no writer is mid-transaction.

        Writers hold ``lock`` from Blob creation through commit, so taking the
        snapshot inside the lock means every Blob written before this point is
        either referenced by committed state or by none at all. The lock is held
        only while the snapshot is established, not while it is read.
        """

        pool = self._read_pool
        if pool is None:
            with self.lock:
                yield self.connection()
            return
        with ExitStack() as stack:
            with self._writer_scope(), self.lock:
                connection = stack.enter_context(pool.try_transaction())
                if connection is not None:
                    connection.execute("SELECT COUNT(*) FROM sqlite_master").fetchone()
            if connection is None:
                # Without a snapshot connection, collect under the lock as before.
                with self._writer_scope(), self.lock:
                    yield self.connection()
                return
            yield connection

    def close(self) -> None:
        with self.lock:
            self._close_resources()

    def mark_failed(self, error: BaseException) -> None:
        self._close_resources()
        self.health_state = "health_only"
        self.health_code = _safe_health_code(error)

    def _close_resources(self) -> None:
        self._memory = None
        if self._read_pool is not None:
            self._read_pool.close()
            self._read_pool = None
        if self._connection is not None:
            self._connection.close()
            self._connection = None
        self._json_blobs = None
        if self._lock_descriptor is not None:
            os.close(self._lock_descriptor)
            self._lock_descriptor = None

    def health(self) -> dict[str, object]:
        result: dict[str, object] = {"state": self.health_state}
        if self.health_code is not None:
            result["code"] = self.health_code
        return result

    def execute_idempotent(
        self,
        action: Callable[[sqlite3.Connection], T],
        *,
        operation_id: str | None = None,
        operation_scope: str | None = None,
        operation_request: dict[str, object] | None = None,
    ) -> T:
        with self.transaction() as connection:
            return execute_idempotent(
                connection,
                action,
                operation_id=operation_id,
                operation_scope=operation_scope,
                operation_request=operation_request,
            )

    def execute_idempotent_committed(
        self,
        action: Callable[[sqlite3.Connection], CommittedMutation[T]],
        *,
        operation_id: str | None = None,
        operation_scope: str | None = None,
        operation_request: dict[str, object] | None = None,
        serialize_value: Callable[[T], object],
        deserialize_value: Callable[[object], T],
    ) -> CommittedMutation[T]:
        """Commit a typed mutation and retain only its durable value for replay.

        Event/outbox records are transactional facts.  An idempotent replay
        returns the same durable value without presenting already-committed
        events as newly emitted.
        """

        with self.transaction() as connection:
            return execute_idempotent_committed(
                connection,
                action,
                operation_id=operation_id,
                operation_scope=operation_scope,
                operation_request=operation_request,
                serialize_value=serialize_value,
                deserialize_value=deserialize_value,
            )

    def operation_result(
        self, operation_id: str, scope: str, request: dict[str, object]
    ) -> object | None:
        request_hash = canonical_hash(request)
        with self.lock:
            row = self.connection().execute(
                "SELECT * FROM operations WHERE id = ? AND scope = ?",
                (operation_id, scope),
            ).fetchone()
        if row is None:
            return None
        if row["request_hash"] != request_hash:
            raise OperationConflictError("operation id was reused")
        if row["status"] == "failed":
            _raise_operation_failed(row)
        if row["status"] != "completed" or row["result_json"] is None:
            raise OperationInProgressError("operation is still in progress")
        return json.loads(row["result_json"])

    def prepare_operation(
        self, operation_id: str, scope: str, request: dict[str, object]
    ) -> object | None:
        """Durably reserve an external side-effect operation before execution."""

        request_hash = canonical_hash(request)
        with self.transaction() as connection:
            row = connection.execute(
                "SELECT * FROM operations WHERE id = ? AND scope = ?",
                (operation_id, scope),
            ).fetchone()
            if row is not None:
                if row["request_hash"] != request_hash:
                    raise OperationConflictError("operation id was reused")
                if row["status"] == "failed":
                    _raise_operation_failed(row)
                if row["status"] != "completed" or row["result_json"] is None:
                    raise OperationInProgressError("operation is still in progress")
                return json.loads(row["result_json"])
            connection.execute(
                """
                INSERT INTO operations (id, scope, request_hash, status, created_at)
                VALUES (?, ?, ?, 'in_progress', ?)
                """,
                (operation_id, scope, request_hash, now_ms()),
            )
        return None

    def complete_operation(
        self,
        operation_id: str,
        scope: str,
        request: dict[str, object],
        result: dict[str, object],
    ) -> dict[str, object]:
        """Complete a prepared external operation in a second short transaction."""

        request_hash = canonical_hash(request)
        with self.transaction() as connection:
            row = connection.execute(
                "SELECT * FROM operations WHERE id = ? AND scope = ?",
                (operation_id, scope),
            ).fetchone()
            if row is None:
                raise StorageError("external operation was not prepared")
            if row["request_hash"] != request_hash:
                raise OperationConflictError("operation id was reused")
            if row["status"] == "failed":
                _raise_operation_failed(row)
            if row["status"] == "completed" and row["result_json"] is not None:
                replay = json.loads(row["result_json"])
                if not isinstance(replay, dict):
                    raise StorageError("external operation result is invalid")
                return replay
            encoded = json.dumps(
                result, ensure_ascii=False, separators=(",", ":"), sort_keys=True
            )
            updated = connection.execute(
                """
                UPDATE operations
                SET status = 'completed', result_json = ?, completed_at = ?
                WHERE id = ? AND scope = ? AND status = 'in_progress'
                """,
                (encoded, now_ms(), operation_id, scope),
            )
            if updated.rowcount != 1:
                raise OperationInProgressError("operation could not be completed")
        return result

    def fail_operation(
        self,
        operation_id: str,
        scope: str,
        request: dict[str, object],
        *,
        error_code: str,
        side_effects_may_exist: bool,
    ) -> None:
        """Finalize a prepared external operation as a terminal failure."""

        request_hash = canonical_hash(request)
        encoded = json.dumps(
            {
                "outcome": "failed",
                "errorCode": error_code,
                "sideEffectsMayExist": side_effects_may_exist,
            },
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        with self.transaction() as connection:
            row = connection.execute(
                "SELECT * FROM operations WHERE id = ? AND scope = ?",
                (operation_id, scope),
            ).fetchone()
            if row is None:
                raise StorageError("external operation was not prepared")
            if row["request_hash"] != request_hash:
                raise OperationConflictError("operation id was reused")
            if row["status"] == "failed":
                _raise_operation_failed(row)
            if row["status"] == "completed":
                return
            updated = connection.execute(
                """
                UPDATE operations
                SET status = 'failed', result_json = ?, completed_at = ?
                WHERE id = ? AND scope = ? AND status = 'in_progress'
                """,
                (encoded, now_ms(), operation_id, scope),
            )
            if updated.rowcount != 1:
                raise OperationInProgressError("operation could not be failed")

    def workspace_overlaps_data(
        self,
        workspace: Path,
        *,
        allowed_roots: tuple[Path, ...] = (),
    ) -> bool:
        if self.data_directory is None:
            raise StorageError("storage is not initialized")
        workspace = workspace.resolve(strict=False)
        if any(
            workspace == root or root in workspace.parents
            for root in (path.resolve(strict=False) for path in allowed_roots)
        ):
            return False
        return (
            workspace == self.data_directory
            or workspace in self.data_directory.parents
            or self.data_directory in workspace.parents
        )


class Repository:
    def __init__(self, database: Database) -> None:
        self.database = database

    @property
    def lock(self) -> MonitoredRLock:
        return self.database.lock

    def _connection(self) -> sqlite3.Connection:
        return self.database.connection()

    def _write(
        self,
        action: Callable[[sqlite3.Connection], T],
        *,
        operation_id: str | None = None,
        operation_scope: str | None = None,
        operation_request: dict[str, object] | None = None,
    ) -> T:
        return self.database.execute_idempotent(
            action,
            operation_id=operation_id,
            operation_scope=operation_scope,
            operation_request=operation_request,
        )

    def _write_committed(
        self,
        action: Callable[[sqlite3.Connection], CommittedMutation[T]],
        *,
        operation_id: str | None = None,
        operation_scope: str | None = None,
        operation_request: dict[str, object] | None = None,
        serialize_value: Callable[[T], object],
        deserialize_value: Callable[[object], T],
    ) -> CommittedMutation[T]:
        return self.database.execute_idempotent_committed(
            action,
            operation_id=operation_id,
            operation_scope=operation_scope,
            operation_request=operation_request,
            serialize_value=serialize_value,
            deserialize_value=deserialize_value,
        )

    @staticmethod
    def _next_ordinal(connection: sqlite3.Connection, run_id: str) -> int:
        row = connection.execute(
            "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next_ordinal FROM items WHERE run_id = ?",
            (run_id,),
        ).fetchone()
        return row["next_ordinal"]

    def _workspace_overlaps_data(
        self,
        workspace: Path,
        *,
        allowed_roots: tuple[Path, ...] = (),
    ) -> bool:
        return self.database.workspace_overlaps_data(
            workspace,
            allowed_roots=allowed_roots,
        )


def execute_idempotent(
    connection: sqlite3.Connection,
    action: Callable[[sqlite3.Connection], T],
    *,
    operation_id: str | None,
    operation_scope: str | None,
    operation_request: dict[str, object] | None,
) -> T:
    if operation_id is None:
        return action(connection)
    assert operation_scope is not None and operation_request is not None
    request_hash = canonical_hash(operation_request)
    existing = connection.execute(
        "SELECT * FROM operations WHERE id = ? AND scope = ?",
        (operation_id, operation_scope),
    ).fetchone()
    if existing is not None:
        if existing["request_hash"] != request_hash:
            raise OperationConflictError("operation id was reused")
        if existing["status"] == "failed":
            _raise_operation_failed(existing)
        if existing["status"] != "completed" or existing["result_json"] is None:
            raise OperationInProgressError("operation is still in progress")
        return json.loads(existing["result_json"])
    now = now_ms()
    connection.execute(
        """
        INSERT INTO operations (id, scope, request_hash, status, created_at)
        VALUES (?, ?, ?, 'in_progress', ?)
        """,
        (operation_id, operation_scope, request_hash, now),
    )
    result = action(connection)
    connection.execute(
        """
        UPDATE operations
        SET status = 'completed', result_json = ?, completed_at = ?
        WHERE id = ? AND scope = ? AND status = 'in_progress'
        """,
        (
            json.dumps(result, ensure_ascii=False, separators=(",", ":"), sort_keys=True),
            now_ms(),
            operation_id,
            operation_scope,
        ),
    )
    return result


def execute_idempotent_committed(
    connection: sqlite3.Connection,
    action: Callable[[sqlite3.Connection], CommittedMutation[T]],
    *,
    operation_id: str | None,
    operation_scope: str | None,
    operation_request: dict[str, object] | None,
    serialize_value: Callable[[T], object],
    deserialize_value: Callable[[object], T],
) -> CommittedMutation[T]:
    """Typed counterpart to :func:`execute_idempotent`.

    The operations table stores JSON for a durable value replay.  It does not
    store event identities: those are durable outbox facts created during the
    original transaction and must not be delivered twice.
    """

    if operation_id is None:
        return action(connection)
    assert operation_scope is not None and operation_request is not None
    request_hash = canonical_hash(operation_request)
    existing = connection.execute(
        "SELECT * FROM operations WHERE id = ? AND scope = ?",
        (operation_id, operation_scope),
    ).fetchone()
    if existing is not None:
        if existing["request_hash"] != request_hash:
            raise OperationConflictError("operation id was reused")
        if existing["status"] == "failed":
            _raise_operation_failed(existing)
        if existing["status"] != "completed" or existing["result_json"] is None:
            raise OperationInProgressError("operation is still in progress")
        value = deserialize_value(json.loads(existing["result_json"]))
        return CommittedMutation(value, ())

    now = now_ms()
    connection.execute(
        """
        INSERT INTO operations (id, scope, request_hash, status, created_at)
        VALUES (?, ?, ?, 'in_progress', ?)
        """,
        (operation_id, operation_scope, request_hash, now),
    )
    mutation = action(connection)
    connection.execute(
        """
        UPDATE operations
        SET status = 'completed', result_json = ?, completed_at = ?
        WHERE id = ? AND scope = ? AND status = 'in_progress'
        """,
        (
            json.dumps(
                serialize_value(mutation.value),
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            ),
            now_ms(),
            operation_id,
            operation_scope,
        ),
    )
    return mutation


def canonical_hash(value: object) -> str:
    encoded = json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _raise_operation_failed(row: sqlite3.Row) -> None:
    result_json = row["result_json"]
    if result_json is None:
        raise StorageError("failed operation result is unavailable")
    try:
        envelope = json.loads(result_json)
    except (TypeError, json.JSONDecodeError) as error:
        raise StorageError("failed operation result is invalid") from error
    if (
        not isinstance(envelope, dict)
        or envelope.get("outcome") != "failed"
        or not isinstance(envelope.get("errorCode"), str)
        or not isinstance(envelope.get("sideEffectsMayExist"), bool)
    ):
        raise StorageError("failed operation result is invalid")
    raise OperationFailedError(
        envelope["errorCode"],
        side_effects_may_exist=envelope["sideEffectsMayExist"],
    )


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def _default_data_directory() -> Path:
    configured = os.environ.get("EIDOS_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".eidos"


def _safe_health_code(error: BaseException) -> str:
    if isinstance(error, StorageError):
        code = str(error)
        if code in {
            "state_locked",
            "schema_revision_unsupported",
            "schema_migration_failed",
            "database_corrupt",
            "foreign_key_violation",
            "storage_pragmas_invalid",
            "reserve_invalid",
        }:
            return code
        return "state_security_invalid"
    if isinstance(error, sqlite3.DatabaseError):
        return "database_corrupt"
    return "storage_io_error"


def _acquire_state_lock(path: Path) -> int:
    if path.is_symlink():
        raise StorageError("state_security_invalid")
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    descriptor = local_files.open_file(path, flags, 0o600)
    try:
        metadata = os.fstat(descriptor)
        if (
            not stat.S_ISREG(metadata.st_mode)
            or not local_files.has_private_access(descriptor, metadata, 0o600)
        ):
            raise StorageError("state_security_invalid")
        try:
            local_files.lock_exclusive(descriptor)
        except BlockingIOError:
            raise StorageError("state_locked") from None
        return descriptor
    except Exception:
        os.close(descriptor)
        raise


def _prepare_reserve(path: Path) -> None:
    if path.is_symlink():
        raise StorageError("reserve_invalid")
    if not path.exists():
        descriptor = local_files.open_file(
            path,
            os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        try:
            block = b"\xa5" * 64 * 1024
            for _ in range(RESERVE_BYTES // len(block)):
                os.write(descriptor, block)
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    metadata = path.stat()
    allocated = getattr(metadata, "st_blocks", 0) * 512
    if (
        not stat.S_ISREG(metadata.st_mode)
        or not local_files.has_private_access(path, metadata, 0o600)
        or metadata.st_size != RESERVE_BYTES
        or (allocated and allocated < RESERVE_BYTES)
    ):
        raise StorageError("reserve_invalid")


def _table_names(connection: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
    }


def _verify_pragmas(connection: sqlite3.Connection) -> None:
    foreign_keys = connection.execute("PRAGMA foreign_keys").fetchone()[0]
    journal_mode = connection.execute("PRAGMA journal_mode").fetchone()[0]
    busy_timeout = connection.execute("PRAGMA busy_timeout").fetchone()[0]
    if foreign_keys != 1 or str(journal_mode).lower() != "wal" or busy_timeout < 5000:
        raise StorageError("storage_pragmas_invalid")


def _full_check_is_fresh(stamp: Path) -> bool:
    try:
        if stamp.is_symlink():
            return False
        checked_at = int(stamp.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return False
    age = time.time() - checked_at
    return 0 <= age < FULL_INTEGRITY_INTERVAL_SECONDS


def _write_integrity_stamp(stamp: Path) -> None:
    """Best-effort cache of the last passing full check; failure only costs a rescan."""
    try:
        if stamp.is_symlink():
            stamp.unlink()
        temporary = stamp.with_name(stamp.name + ".tmp")
        temporary.write_text(str(int(time.time())), encoding="ascii")
        os.chmod(temporary, 0o600)
        local_files.replace(temporary, stamp)
    except OSError:
        pass


def _verify_integrity(connection: sqlite3.Connection) -> None:
    if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise StorageError("database_corrupt")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise StorageError("foreign_key_violation")


def _prepare_private_directory(path: Path) -> None:
    if path.is_symlink():
        raise StorageError("data directory must not be a symlink")
    if not path.exists():
        path.mkdir(mode=0o700, parents=True)
    metadata = path.stat()
    if not stat.S_ISDIR(metadata.st_mode):
        raise StorageError("data directory must be a directory")
    if not local_files.has_private_access(path, metadata, 0o700):
        raise StorageError("data directory owner or mode is invalid")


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
    metadata = path.stat()
    if not stat.S_ISREG(metadata.st_mode):
        raise StorageError("database must be a regular file")
    if not local_files.has_private_access(path, metadata, 0o600):
        raise StorageError("database owner or mode is invalid")
