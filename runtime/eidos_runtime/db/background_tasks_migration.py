from __future__ import annotations

import sqlite3


# Background facts only. Status, exit code and termination stay in
# tool_calls.result_json so this table never becomes a second authority.
_BACKGROUND_TASKS_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS background_tasks (
    tool_call_id TEXT PRIMARY KEY REFERENCES tool_calls(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE RESTRICT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
    origin TEXT NOT NULL CHECK (origin IN ('auto', 'explicit', 'promoted')),
    created_at INTEGER NOT NULL,
    leader_exit_code INTEGER,
    leader_exited_at INTEGER,
    stopped_by TEXT CHECK (stopped_by IN ('model', 'user')),
    observed_at INTEGER,
    observed_via TEXT CHECK (observed_via IN ('notice', 'poll')),
    CHECK ((observed_at IS NULL) = (observed_via IS NULL))
);
CREATE INDEX IF NOT EXISTS background_tasks_session
    ON background_tasks(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS background_tasks_unobserved
    ON background_tasks(run_id) WHERE observed_at IS NULL;
"""
_RUN_WAITING_FOR_SQL = """
ALTER TABLE runs ADD COLUMN waiting_for TEXT CHECK (waiting_for IN ('background_tasks'));
"""
BACKGROUND_TASKS_SCHEMA_SQL = _BACKGROUND_TASKS_TABLE_SQL + _RUN_WAITING_FOR_SQL

_TARGET_COLUMNS = {
    "tool_call_id", "run_id", "session_id", "origin", "created_at", "leader_exit_code",
    "leader_exited_at", "stopped_by", "observed_at", "observed_via",
}


def migrate_background_tasks(connection: sqlite3.Connection) -> None:
    """Upgrade schema v59 to v60 in one transaction."""
    try:
        connection.executescript("BEGIN IMMEDIATE;\n" + _BACKGROUND_TASKS_TABLE_SQL)
        if {row[1] for row in connection.execute("PRAGMA table_info(background_tasks)")} != _TARGET_COLUMNS:
            raise sqlite3.IntegrityError("invalid background tasks table")
        if not any(row[1] == "waiting_for" for row in connection.execute("PRAGMA table_info(runs)")):
            connection.execute(_RUN_WAITING_FOR_SQL)
        connection.execute("PRAGMA user_version = 60")
        connection.commit()
    except BaseException:
        if connection.in_transaction:
            connection.rollback()
        raise
