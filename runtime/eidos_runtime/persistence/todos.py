"""Read the step list from committed ``update_todos`` ToolResults.

There is no table of its own: the latest successful call of a Run is that Run's
list. Rewind keeps the conversation, and a fork inherits these calls through
its history entries, so neither needs separate lineage.
"""

from __future__ import annotations

import json
import sqlite3

from eidos_runtime.db.database import Repository
from eidos_runtime.domain.todos import TODO_TOOL_NAME, TodoListSnapshot, todo_snapshot_from_result

# Failed or malformed calls are skipped while looking for the latest valid one.
_SCAN_LIMIT = 64
# Like the tray: a Run that succeeded closed its list, even with unchecked steps.
_CARRIED_STATUSES = frozenset({"stopped", "canceled", "failed", "interrupted"})


class TodoRepository(Repository):
    def latest_for_run(self, run_id: str) -> TodoListSnapshot | None:
        with self.database.read_scope(), self.lock:
            return _latest_for_run(self._connection(), run_id)

    def current_for_session(self, session_id: str) -> TodoListSnapshot | None:
        """The list of the session's latest started Run, which the tray describes."""
        with self.database.read_scope(), self.lock:
            connection = self._connection()
            row = connection.execute(
                "SELECT id FROM runs WHERE session_id=? AND started_at IS NOT NULL "
                "ORDER BY creation_seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            return _latest_for_run(connection, str(row["id"])) if row is not None else None

    def previous_unfinished(self, run_id: str) -> TodoListSnapshot | None:
        """Unfinished steps left by the Run just before this one, if it ended early."""
        with self.database.read_scope(), self.lock:
            connection = self._connection()
            current = connection.execute(
                "SELECT session_id, creation_seq FROM runs WHERE id=?", (run_id,),
            ).fetchone()
            if current is None:
                return None
            previous = connection.execute(
                "SELECT id, status FROM runs WHERE session_id=? AND creation_seq<? AND started_at IS NOT NULL "
                "ORDER BY creation_seq DESC LIMIT 1",
                (current["session_id"], current["creation_seq"]),
            ).fetchone()
            if previous is not None:
                snapshot = (
                    _latest_for_run(connection, str(previous["id"]))
                    if previous["status"] in _CARRIED_STATUSES else None
                )
            else:
                snapshot = _latest_inherited(connection, str(current["session_id"]))
        return snapshot if snapshot is not None and snapshot.unfinished else None


def _latest_for_run(connection: sqlite3.Connection, run_id: str) -> TodoListSnapshot | None:
    rows = connection.execute(
        """
        SELECT i.id AS item_id, tc.provenance_json,
               COALESCE(tc.ui_result_json, tc.result_json) AS result_json
        FROM items i
        JOIN tool_calls tc ON tc.item_id = i.id
        WHERE i.run_id = ? AND tc.tool_name = ? AND tc.status = 'completed'
        ORDER BY tc.model_step_index DESC, tc.batch_order DESC, i.creation_seq DESC
        LIMIT ?
        """,
        (run_id, TODO_TOOL_NAME, _SCAN_LIMIT),
    ).fetchall()
    for row in rows:
        snapshot = todo_snapshot_from_result(
            run_id=run_id, item_id=str(row["item_id"]),
            provenance=row["provenance_json"], result=row["result_json"],
        )
        if snapshot is not None:
            return snapshot
    return None


def _latest_inherited(connection: sqlite3.Connection, session_id: str) -> TodoListSnapshot | None:
    """A fork's first Run continues from the last inherited Run."""
    if connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_history_entries'"
    ).fetchone() is None:
        return None
    last = connection.execute(
        "SELECT run_id FROM session_history_entries WHERE session_id=? ORDER BY sequence DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    if last is None:
        return None
    source = connection.execute("SELECT status FROM runs WHERE id=?", (last["run_id"],)).fetchone()
    if source is None or source["status"] not in _CARRIED_STATUSES:
        return None
    rows = connection.execute(
        """
        SELECT item_id, record_json FROM session_history_entries
        WHERE session_id = ? AND run_id = ?
          AND json_extract(record_json, '$.item.toolCall.toolName') = ?
          AND json_extract(record_json, '$.item.toolCall.status') = 'completed'
        ORDER BY sequence DESC
        LIMIT ?
        """,
        (session_id, last["run_id"], TODO_TOOL_NAME, _SCAN_LIMIT),
    ).fetchall()
    for row in rows:
        try:
            record = json.loads(row["record_json"])
        except ValueError:
            continue
        item = record.get("item") if isinstance(record, dict) else None
        tool_call = item.get("toolCall") if isinstance(item, dict) else None
        if not isinstance(tool_call, dict):
            continue
        snapshot = todo_snapshot_from_result(
            run_id=str(last["run_id"]), item_id=str(row["item_id"]),
            provenance=tool_call.get("provenance"), result=tool_call.get("resultJson"),
        )
        if snapshot is not None:
            return snapshot
    return None
