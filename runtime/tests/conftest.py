from __future__ import annotations

import sqlite3

import pytest
from pathlib import Path

from schema_fixtures import remove_goal_schema


@pytest.fixture(autouse=True)
def isolated_projectless_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Every Runtime test owns its workspace root, including child Runtime processes."""
    monkeypatch.setenv("EIDOS_PROJECTLESS_ROOT", str(tmp_path / "Eidos"))


@pytest.fixture
def downgrade_project_workspaces_schema():
    """Remove v45, v47, v48 and v51 additions before fixtures rebuild a legacy database."""
    def downgrade(connection: sqlite3.Connection) -> None:
        # Goal triggers refer to memory tables that older fixtures drop next.
        remove_goal_schema(connection)
        connection.execute("DROP TABLE IF EXISTS session_browser_grants")
        connection.execute("DROP TABLE IF EXISTS browser_settings")
        connection.execute("DROP TABLE IF EXISTS project_roots")
        for index in ("sessions_project", "review_comments_workspace"):
            connection.execute(f"DROP INDEX IF EXISTS {index}")
        for table, names in {
            "projects": ("revision", "primary_root_id"),
            "sessions": ("project_id", "workspace_roots_json"),
            "review_comments": ("root_id",),
            "worktrees": (
                "repository_root",
                "git_common_dir",
                "git_dir_dev",
                "git_dir_inode",
                "git_dir_uid",
            ),
            "worktree_snapshots": ("repository_root", "git_common_dir"),
            "worktree_lifecycle_operations": ("workspace_roots_json", "project_revision"),
        }.items():
            columns = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
            for name in names:
                if name in columns:
                    connection.execute(f"ALTER TABLE {table} DROP COLUMN {name}")
    return downgrade


@pytest.fixture
def downgrade_document_memory_schema(downgrade_project_workspaces_schema):
    """Restore the v39 memory shape expected by the v40 migration."""
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_project_workspaces_schema(connection)
        connection.execute("DROP TABLE IF EXISTS personalization_settings")
        for trigger in (
            "memory_source_insert",
            "memory_source_change",
            "memory_source_delete",
            "memory_scope_revoke",
            "memory_session_use_revoke",
            "memory_scope_changed",
        ):
            connection.execute(f"DROP TRIGGER IF EXISTS {trigger}")
        for table in (
            "memory_evidence",
            "memory_revisions",
            "memory_indexes",
            "memory_documents",
            "memory_metadata",
        ):
            connection.execute(f"DROP TABLE IF EXISTS {table}")
        columns = {
            row[1]
            for row in connection.execute(
                "PRAGMA table_info(step_resolution_snapshots)"
            )
        }
        if "memory_revoked" in columns:
            connection.execute(
                "ALTER TABLE step_resolution_snapshots DROP COLUMN memory_revoked"
            )
        scope_columns = {
            row[1]
            for row in connection.execute("PRAGMA table_info(memory_scopes)")
        }
        if "settings_json" not in scope_columns:
            connection.execute(
                "ALTER TABLE memory_scopes ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'"
            )
            connection.execute(
                """
                UPDATE memory_scopes
                SET settings_json = CASE mode
                    WHEN 'auto' THEN '{"useEnabled":true,"generateEnabled":true}'
                    WHEN 'read' THEN '{"useEnabled":true,"generateEnabled":false}'
                    ELSE '{"useEnabled":false,"generateEnabled":false}'
                END
                """
            )

    return downgrade


@pytest.fixture
def downgrade_hooks_schema():
    def downgrade(connection: sqlite3.Connection) -> None:
        connection.execute("DROP TABLE IF EXISTS personalization_settings")
        connection.execute("DROP TABLE IF EXISTS hook_sources")
        connection.execute("DROP TABLE IF EXISTS mcp_connections")
        connection.execute("DROP TABLE IF EXISTS plugin_versions")
        connection.execute("DROP TABLE IF EXISTS hook_pending_events")
        connection.execute("DROP TABLE IF EXISTS hook_invocations")
        connection.execute("DROP TABLE IF EXISTS plugin_hook_trust")
    return downgrade


@pytest.fixture
def downgrade_shell_environment_schema(downgrade_hooks_schema):
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_hooks_schema(connection)
        connection.execute("DROP TABLE IF EXISTS shell_environment_settings")
    return downgrade


@pytest.fixture
def downgrade_web_search_schema(downgrade_shell_environment_schema):
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_shell_environment_schema(connection)
        connection.execute("DROP INDEX IF EXISTS run_web_search_credential_ref")
        connection.execute("DROP TABLE IF EXISTS run_web_search_snapshots")
        connection.execute("DROP TABLE IF EXISTS web_search_settings")
    return downgrade


@pytest.fixture
def downgrade_search_schema(downgrade_web_search_schema):
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_web_search_schema(connection)
        for row in connection.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'search_%'").fetchall():
            connection.execute(f'DROP TRIGGER "{row[0]}"')
        for name in ("search_fts", "search_documents", "search_pending", "search_index_state"):
            connection.execute(f'DROP TABLE IF EXISTS "{name}"')
    return downgrade


@pytest.fixture
def downgrade_channel_schema(downgrade_search_schema):
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_search_schema(connection)
        connection.execute("DROP INDEX IF EXISTS steps_run_ordinal")
        connection.execute("DROP INDEX IF EXISTS model_request_retry_index")
        columns = {row[1] for row in connection.execute("PRAGMA table_info(model_attempts)")}
        for column in ("request_group_id", "retry_index", "retry_deadline_at", "assistant_item_id"):
            if column in columns:
                connection.execute(f"ALTER TABLE model_attempts DROP COLUMN {column}")
        for name in ("channel_memory_insert", "channel_origin_memory"):
            connection.execute(f"DROP TRIGGER IF EXISTS {name}")
        for name in ("channel_deliveries", "channel_run_origins", "channel_inbound", "channel_sessions", "channel_connections"):
            connection.execute(f"DROP TABLE IF EXISTS {name}")
    return downgrade


@pytest.fixture
def downgrade_custom_agents_schema(downgrade_channel_schema):
    """Remove v29 objects before reconstructing an older schema fixture."""
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_channel_schema(connection)
        from eidos_runtime.db.agent_roles_migration import AGENT_ROLE_CHECK
        connection.execute("DROP TABLE IF EXISTS run_agent_catalogs")
        columns = {row[1] for row in connection.execute("PRAGMA table_info(agent_delegations)")}
        for column in ("definition_json", "spawn_request_json"):
            if column in columns:
                connection.execute(f"ALTER TABLE agent_delegations DROP COLUMN {column}")
        row = connection.execute("SELECT sql FROM sqlite_master WHERE name='agent_delegations' AND type='table'").fetchone()
        if row is None or "length(role) BETWEEN 1 AND 64" not in row[0]:
            return
        schema = row[0].replace("CREATE TABLE agent_delegations", "CREATE TABLE agent_delegations_legacy", 1).replace(
            'CREATE TABLE "agent_delegations"', "CREATE TABLE agent_delegations_legacy", 1).replace(
            "length(role) BETWEEN 1 AND 64", AGENT_ROLE_CHECK, 1)
        indexes = [row[0] for row in connection.execute("SELECT sql FROM sqlite_master WHERE tbl_name='agent_delegations' AND type IN ('index','trigger') AND sql IS NOT NULL")]
        connection.execute(schema)
        connection.execute("INSERT INTO agent_delegations_legacy SELECT * FROM agent_delegations")
        connection.execute("DROP TABLE agent_delegations")
        connection.execute("ALTER TABLE agent_delegations_legacy RENAME TO agent_delegations")
        for statement in indexes:
            connection.execute(statement)
    return downgrade


@pytest.fixture
def downgrade_automation_schema(downgrade_custom_agents_schema):
    """Remove the v28 additions when a test rebuilds an older schema fixture."""
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_custom_agents_schema(connection)
        connection.execute("DROP TRIGGER IF EXISTS automation_memory_insert")
        connection.execute("DROP TRIGGER IF EXISTS automation_origin_memory")
        for table in (
            "automation_run_origins",
            "scheduled_occurrences",
            "scheduled_tasks",
        ):
            connection.execute(f"DROP TABLE IF EXISTS {table}")

    return downgrade


@pytest.fixture
def downgrade_session_fork_schema(
    downgrade_automation_schema, downgrade_project_workspaces_schema
):
    """Remove v26 and newer additions when rebuilding a legacy fixture."""
    def downgrade(connection: sqlite3.Connection) -> None:
        downgrade_project_workspaces_schema(connection)
        # Remove the latest feature objects first. Their triggers refer to
        # memory tables that older-schema fixtures remove below.
        downgrade_automation_schema(connection)
        for table in (
            "session_history_resources",
            "session_history_entries",
            "session_forks",
        ):
            connection.execute(f"DROP TABLE IF EXISTS {table}")
        columns = {
            row[1]
            for row in connection.execute(
                "PRAGMA table_info(worktree_lifecycle_operations)"
            )
        }
        if "request_hash" in columns:
            connection.execute(
                "ALTER TABLE worktree_lifecycle_operations DROP COLUMN request_hash"
            )

    return downgrade


# Test layers are assigned at collection time so product tests stay focused on
# behavior instead of repeating infrastructure markers in every file. Keep this
# list conservative: Fast is the default; suites that cross durable/process/Git
# boundaries are explicitly promoted to Integration, Platform, and/or Slow.
INTEGRATION_FILES = frozenset(
    {
        "test_codex_hooks.py",
        "test_hook_lifecycle.py",
        "test_hook_background.py",
        "test_hook_mcp.py",
        "test_hook_protocol.py",
        "test_agent_roles_migration.py",
        "test_agent_result_delivery.py",
        "test_application_boundary.py",
        "test_application_protocol_routing.py",
        "test_approval_application.py",
        "test_collaboration.py",
        "test_custom_agents.py",
        "test_corrective_integration.py",
        "test_direct_workspace.py",
        "test_event_delivery_recovery.py",
        "test_events_operations.py",
        "test_execution_attempt_persistence.py",
        "test_execution_gates.py",
        "test_shell_completion_recovery.py",
        "test_extension_storage.py",
        "test_git_backend.py",
        "test_git_observation_integrity.py",
        "test_git_process_hardening.py",
        "test_git_typed_backend_closure.py",
        "test_git_worktree_kernel.py",
        "test_managed_run_admission.py",
        "test_mcp.py",
        "test_mcp_auth.py",
        "test_mcp_sandbox.py",
        "test_remote_mcp.py",
        "test_model_persistence.py",
        "test_model_reasoning_replay.py",
        "test_phase2_runtime.py",
        "test_phase3_runtime.py",
        "test_phase3a_thread_execution.py",
        "test_worktree_retention_restore.py",
        "test_phase5a_runtime_lifecycle.py",
        "test_phase5b0_runtime_hardening.py",
        "test_phase5b_fault_injection.py",
        "test_phase5b_protocol_finalization.py",
        "test_phase5b_tool_execution.py",
        "test_phase5b_workspace_manifest.py",
        "test_phase5c_async_operations.py",
        "test_phase5c_event_outbox.py",
        "test_phase5c_fault_wiring.py",
        "test_phase5c_parallel_convergence.py",
        "test_phase5c_process_recovery.py",
        "test_phase5c_resource_registry.py",
        "test_phase5c_tool_state_machine.py",
        "test_phase5c_workspace_index.py",
        "test_planning.py",
        "test_project_lifecycle.py",
        "test_projectless_workspaces.py",
        "test_plugins.py",
        "test_plugin_activation.py",
        "test_plugin_upgrades.py",
        "test_repository_application_persistence.py",
        "test_repository_persistence.py",
        "test_repository_watcher.py",
        "test_repository_workspace_runtime.py",
        "test_response_actions.py",
        "test_runtime_distribution.py",
        "test_runtime_loop.py",
        "test_run_scheduling.py",
        "test_runtime_reliability_regressions.py",
        "test_sandbox_permissions.py",
        "test_seatbelt.py",
        "test_seatbelt_file_commit_cache.py",
        "test_server.py",
        "test_session_managed_worktree.py",
        "test_session_run_application.py",
        "test_shell.py",
        "test_storage_schema.py",
        "test_sidebar_pins.py",
        "test_tool_orchestrator.py",
        "test_worktree_lifecycle.py",
    }
)

PLATFORM_FILES = frozenset(
    {
        "test_git_backend.py",
        "test_git_observation_integrity.py",
        "test_git_process_hardening.py",
        "test_git_typed_backend_closure.py",
        "test_git_worktree_kernel.py",
        "test_mcp.py",
        "test_mcp_sandbox.py",
        "test_phase3a_thread_execution.py",
        "test_worktree_retention_restore.py",
        "test_phase5c_process_recovery.py",
        "test_request_dispatch.py",
        "test_runtime_distribution.py",
        "test_sandbox_permissions.py",
        "test_seatbelt.py",
        "test_seatbelt_file_commit_cache.py",
        "test_server.py",
        "test_session_managed_worktree.py",
        "test_shell.py",
        "test_worktree_lifecycle.py",
    }
)

SLOW_FILES = frozenset(
    {
        "test_async_kernel.py",
        "test_event_delivery_recovery.py",
        "test_git_backend.py",
        "test_git_typed_backend_closure.py",
        "test_git_worktree_kernel.py",
        "test_managed_run_admission.py",
        "test_mcp.py",
        "test_phase3a_thread_execution.py",
        "test_worktree_retention_restore.py",
        "test_phase5c_process_recovery.py",
        "test_server.py",
        "test_session_managed_worktree.py",
        "test_shell.py",
        "test_worktree_lifecycle.py",
    }
)


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    for item in items:
        filename = item.path.name
        if filename in INTEGRATION_FILES:
            item.add_marker(pytest.mark.integration)
        if filename in PLATFORM_FILES:
            item.add_marker(pytest.mark.platform)
        if filename in SLOW_FILES:
            item.add_marker(pytest.mark.slow)


TEST_HANG_LIMIT_SECONDS = 300


@pytest.fixture(autouse=True)
def fail_hung_test(request: pytest.FixtureRequest):
    """Turn a hung test (unbounded wait, busy cancel loop) into a failure instead of a stuck run."""
    import signal
    import threading

    if (
        not hasattr(signal, "SIGALRM")
        or threading.current_thread() is not threading.main_thread()
        or request.node.get_closest_marker("large_repository")
    ):
        yield
        return

    def hung(_signum, _frame):
        raise TimeoutError(
            f"{request.node.nodeid} ran longer than {TEST_HANG_LIMIT_SECONDS}s. "
            "Bound every wait with a timeout and wake on events instead of polling."
        )

    previous = signal.signal(signal.SIGALRM, hung)
    signal.alarm(TEST_HANG_LIMIT_SECONDS)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
