from __future__ import annotations

import sqlite3


_REMOTE_CONNECTIONS_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS remote_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    username TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    directory TEXT NOT NULL,
    host_public_key TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);
"""
_SESSION_BINDING_SQL = """
ALTER TABLE sessions ADD COLUMN remote_connection_id TEXT REFERENCES remote_connections(id);
"""
REMOTE_CONNECTIONS_SCHEMA_SQL = _REMOTE_CONNECTIONS_TABLE_SQL + _SESSION_BINDING_SQL


def migrate_remote_connections(connection: sqlite3.Connection) -> None:
    try:
        connection.executescript("BEGIN IMMEDIATE;\n" + _REMOTE_CONNECTIONS_TABLE_SQL)
        target_columns = {"id", "name", "host", "username", "port", "directory", "host_public_key", "revoked"}
        if {row[1] for row in connection.execute("PRAGMA table_info(remote_connections)")} != target_columns:
            raise sqlite3.IntegrityError("invalid remote connections table")
        if not any(row[1] == "remote_connection_id" for row in connection.execute("PRAGMA table_info(sessions)")):
            connection.execute(_SESSION_BINDING_SQL)
        if not any(
            (row[2], row[3], row[4]) == ("remote_connections", "remote_connection_id", "id")
            for row in connection.execute("PRAGMA foreign_key_list(sessions)")
        ):
            raise sqlite3.IntegrityError("invalid remote connection binding")
        connection.execute("PRAGMA user_version = 59")
        connection.commit()
    except BaseException:
        if connection.in_transaction:
            connection.rollback()
        raise
