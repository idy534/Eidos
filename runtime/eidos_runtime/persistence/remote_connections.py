from __future__ import annotations

import sqlite3
from uuid import uuid4

from eidos_runtime.db.database import Repository
from eidos_runtime.domain.remote_connections import (
    RemoteConnection,
    RemoteConnectionInput,
    RemoteConnectionTarget,
    RemoteConnectionUnavailable,
)


MAX_REMOTE_CONNECTIONS = 50


def _connection_record(row: sqlite3.Row) -> RemoteConnection:
    return RemoteConnection.model_validate({**dict(row), "revoked": bool(row["revoked"])})


class RemoteConnectionRepository(Repository):
    def targets(self) -> tuple[RemoteConnectionTarget, ...]:
        with self.lock:
            rows = self._connection().execute(
                "SELECT * FROM remote_connections WHERE revoked = 0 ORDER BY name COLLATE NOCASE, id"
            ).fetchall()
        return tuple(_connection_record(row).target() for row in rows)

    def read(self, connection_id: str) -> RemoteConnection | None:
        with self.lock:
            row = self._connection().execute(
                "SELECT * FROM remote_connections WHERE id = ?", (connection_id,)
            ).fetchone()
        return _connection_record(row) if row is not None else None

    def is_active(self, target: RemoteConnection) -> bool:
        # The launch check needs a fresh committed read, even during a State write.
        with self.database.read_scope():
            return not target.revoked and self.read(target.id) == target

    def add(self, config: RemoteConnectionInput) -> None:
        values = (config.name, config.host, config.username, config.port, config.directory, config.host_public_key)
        with self.database.transaction() as connection:
            if connection.execute(
                "SELECT 1 FROM remote_connections WHERE revoked = 0 AND "
                "name = ? AND host = ? AND username = ? AND port = ? AND directory = ? AND host_public_key = ?",
                values,
            ).fetchone() is not None:
                return
            count = connection.execute(
                "SELECT COUNT(*) FROM remote_connections WHERE revoked = 0"
            ).fetchone()[0]
            if count >= MAX_REMOTE_CONNECTIONS:
                raise ValueError("remote_connection_limit")
            connection.execute(
                "INSERT INTO remote_connections (id, name, host, username, port, directory, host_public_key) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (str(uuid4()), *values),
            )

    def revoke(self, connection_id: str) -> None:
        with self.database.transaction() as connection:
            connection.execute("UPDATE remote_connections SET revoked = 1 WHERE id = ?", (connection_id,))

    @staticmethod
    def require_active(connection: sqlite3.Connection, connection_id: str) -> None:
        if connection.execute(
            "SELECT 1 FROM remote_connections WHERE id = ? AND revoked = 0", (connection_id,)
        ).fetchone() is None:
            raise RemoteConnectionUnavailable("remote connection is unavailable")
