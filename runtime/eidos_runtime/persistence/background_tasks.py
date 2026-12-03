"""Durable facts of background Shell commands.

Status, exit code and termination always come from the run_shell ToolCall
result. This table only adds what is specific to running in the background:
how the command got there, when its started process exited, who stopped it,
and whether the model has seen the result.
"""
from __future__ import annotations

import base64
import json
import sqlite3

from eidos_runtime.db.database import CommittedMutation, Database, now_ms
from eidos_runtime.db.events import append_event
from eidos_runtime.domain.background_tasks import (
    BACKGROUND_OUTPUT_PREVIEW_CHARS,
    MAX_BACKGROUND_TASK_PAGE,
    BackgroundDelivery,
    BackgroundNotice,
    BackgroundOrigin,
    BackgroundStatus,
    BackgroundStopper,
    BackgroundTaskList,
    BackgroundTaskSummary,
)
from eidos_runtime.runtime.state_machine import EventType


class BackgroundTaskNotFound(LookupError):
    pass


_TASK_COLUMNS = """
    b.tool_call_id, b.run_id, b.session_id, b.origin, b.created_at, b.leader_exit_code,
    b.leader_exited_at, b.stopped_by, b.observed_at, b.observed_via,
    t.item_id, t.provider_call_id, t.arguments_json, t.display_intent, t.display_command,
    t.result_json, t.ui_result_json, t.started_at, i.completed_at AS item_completed_at
"""
_TASK_FROM = """
    FROM background_tasks b
    JOIN tool_calls t ON t.id = b.tool_call_id
    JOIN items i ON i.id = t.item_id
"""
# A result has arrived when the command ended or its started process exited.
_ARRIVED = (
    "(COALESCE(json_extract(t.result_json, '$.data.executionStatus'), 'exited') != 'running' "
    "OR b.leader_exited_at IS NOT NULL)"
)


def _result(row: sqlite3.Row) -> dict[str, object]:
    try:
        value = json.loads(row["result_json"] or "{}")
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _data(result: dict[str, object]) -> dict[str, object]:
    data = result.get("data")
    return data if isinstance(data, dict) else {}


def task_status(result: dict[str, object]) -> BackgroundStatus:
    data = _data(result)
    if data.get("executionStatus") == "running":
        return "running"
    termination = data.get("termination")
    if result.get("code") == "runtime_interrupted" or termination == "unknown":
        return "unknown"
    if termination == "terminated":
        return "stopped"
    if termination == "canceled":
        return "canceled"
    if result.get("outcome") == "success":
        return "succeeded"
    return "failed"


def _arguments(row: sqlite3.Row) -> dict[str, object]:
    try:
        value = json.loads(row["arguments_json"] or "{}")
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _command(row: sqlite3.Row) -> str:
    if row["display_command"]:
        return str(row["display_command"])[: 16 * 1024]
    arguments = _arguments(row)
    value = arguments.get("command", arguments.get("cmd", ""))
    return str(value)[: 16 * 1024] if isinstance(value, str) else ""


def _preview(row: sqlite3.Row) -> str:
    try:
        visible = json.loads(row["ui_result_json"] or row["result_json"] or "{}")
    except json.JSONDecodeError:
        return ""
    data = _data(visible) if isinstance(visible, dict) else {}
    text = "\n".join(
        value for value in (data.get("stdout"), data.get("stderr"))
        if isinstance(value, str) and value
    )
    return text[-BACKGROUND_OUTPUT_PREVIEW_CHARS:]


def _delivery(row: sqlite3.Row, status: BackgroundStatus) -> BackgroundDelivery | None:
    if row["observed_via"] is not None:
        return row["observed_via"]
    if status != "running" or row["leader_exited_at"] is not None:
        return "pending"
    return None


def _summary(row: sqlite3.Row) -> BackgroundTaskSummary:
    result = _result(row)
    data = _data(result)
    status = task_status(result)
    arguments = _arguments(row)
    exit_code = data.get("exitCode")
    cwd = arguments.get("cwd", arguments.get("workdir", "."))
    return BackgroundTaskSummary(
        tool_call_id=row["tool_call_id"],
        item_id=row["item_id"],
        run_id=row["run_id"],
        display_intent=row["display_intent"],
        command=_command(row),
        cwd=str(cwd)[:4_096] if isinstance(cwd, str) else ".",
        transport="pty" if data.get("transport") == "pty" else "pipe",
        origin=row["origin"],
        status=status,
        started_at=row["started_at"],
        ended_at=None if status == "running" else row["item_completed_at"],
        exit_code=exit_code if isinstance(exit_code, int) and status != "running" else None,
        leader_exit_code=row["leader_exit_code"],
        stopped_by=row["stopped_by"],
        delivery=_delivery(row, status),
        output_preview=_preview(row),
        output_call_id=str(data.get("outputCallId") or row["provider_call_id"]),
    )


_LATEST = 9_007_199_254_740_991


def _encode_cursor(created_at: int, tool_call_id: str) -> str:
    return base64.urlsafe_b64encode(json.dumps([created_at, tool_call_id]).encode()).decode()


def _decode_cursor(cursor: str) -> tuple[int, str]:
    try:
        created_at, tool_call_id = json.loads(base64.urlsafe_b64decode(cursor.encode()))
    except (ValueError, TypeError) as error:
        raise ValueError("invalid_cursor") from error
    if not isinstance(created_at, int) or not isinstance(tool_call_id, str):
        raise ValueError("invalid_cursor")
    return created_at, tool_call_id


class BackgroundTaskRepository:
    def __init__(self, database: Database):
        self.database = database

    # ---- facts written inside an existing ToolCall transaction ----

    @staticmethod
    def changed_event(connection: sqlite3.Connection, run_id: str, session_id: str,
                      tool_call_id: str, now: int) -> dict[str, object]:
        return append_event(connection, EventType.BACKGROUND_TASK_CHANGED, now, {
            "sessionId": session_id, "runId": run_id, "toolCallId": tool_call_id,
        }, session_id=session_id, run_id=run_id)

    @staticmethod
    def shell_tool_call(connection: sqlite3.Connection, run_id: str, shell_session_id: str) -> str | None:
        row = connection.execute(
            """SELECT t.id FROM tool_calls t JOIN items i ON i.id = t.item_id
               WHERE i.run_id = ? AND t.tool_name = 'run_shell'
                 AND json_extract(t.result_json, '$.data.sessionId') = ?
               LIMIT 1""",
            (run_id, shell_session_id),
        ).fetchone()
        return None if row is None else str(row["id"])

    @classmethod
    def record_in_connection(
        cls, connection: sqlite3.Connection, run_id: str, session_id: str,
        tool_call_id: str, origin: BackgroundOrigin, now: int,
    ) -> dict[str, object] | None:
        inserted = connection.execute(
            """INSERT INTO background_tasks (tool_call_id, run_id, session_id, origin, created_at)
               VALUES (?, ?, ?, ?, ?) ON CONFLICT(tool_call_id) DO NOTHING""",
            (tool_call_id, run_id, session_id, origin, now),
        ).rowcount
        return cls.changed_event(connection, run_id, session_id, tool_call_id, now) if inserted else None

    @classmethod
    def observe_poll_in_connection(
        cls, connection: sqlite3.Connection, run_id: str, session_id: str,
        shell_session_id: str, now: int,
    ) -> dict[str, object] | None:
        """The model saw the end itself through write_stdin or control_shell."""
        tool_call_id = cls.shell_tool_call(connection, run_id, shell_session_id)
        if tool_call_id is None:
            return None
        updated = connection.execute(
            f"""UPDATE background_tasks SET observed_at = ?, observed_via = 'poll'
                WHERE tool_call_id = ? AND observed_at IS NULL
                  AND EXISTS (SELECT 1 FROM background_tasks b JOIN tool_calls t ON t.id = b.tool_call_id
                              WHERE b.tool_call_id = ? AND {_ARRIVED})""",
            (now, tool_call_id, tool_call_id),
        ).rowcount
        return cls.changed_event(connection, run_id, session_id, tool_call_id, now) if updated else None

    @classmethod
    def stopped_in_connection(
        cls, connection: sqlite3.Connection, run_id: str, session_id: str,
        tool_call_id: str, by: BackgroundStopper, now: int,
    ) -> dict[str, object] | None:
        updated = connection.execute(
            """UPDATE background_tasks SET stopped_by = ?
               WHERE tool_call_id = ? AND run_id = ? AND stopped_by IS NULL""",
            (by, tool_call_id, run_id),
        ).rowcount
        return cls.changed_event(connection, run_id, session_id, tool_call_id, now) if updated else None

    @staticmethod
    def has_undelivered_in_connection(connection: sqlite3.Connection, run_id: str) -> bool:
        return connection.execute(
            f"SELECT 1 {_TASK_FROM} WHERE b.run_id = ? AND b.observed_at IS NULL AND {_ARRIVED} LIMIT 1",
            (run_id,),
        ).fetchone() is not None

    # ---- standalone facts ----

    def record_leader_exit(self, tool_call_id: str, exit_code: int | None) -> CommittedMutation[None]:
        now = now_ms()
        with self.database.transaction() as connection:
            row = connection.execute(
                "SELECT run_id, session_id FROM background_tasks WHERE tool_call_id = ? AND leader_exited_at IS NULL",
                (tool_call_id,),
            ).fetchone()
            if row is None:
                return CommittedMutation(None, ())
            connection.execute(
                "UPDATE background_tasks SET leader_exit_code = ?, leader_exited_at = ? WHERE tool_call_id = ?",
                (exit_code, now, tool_call_id),
            )
            event = self.changed_event(connection, row["run_id"], row["session_id"], tool_call_id, now)
        return CommittedMutation(None, (event,))

    def mark_stopped(self, run_id: str, tool_call_id: str, by: BackgroundStopper) -> CommittedMutation[None]:
        now = now_ms()
        with self.database.transaction() as connection:
            row = connection.execute(
                "SELECT session_id FROM background_tasks WHERE tool_call_id = ? AND run_id = ?",
                (tool_call_id, run_id),
            ).fetchone()
            if row is None:
                raise BackgroundTaskNotFound(tool_call_id)
            event = self.stopped_in_connection(connection, run_id, row["session_id"], tool_call_id, by, now)
        return CommittedMutation(None, () if event is None else (event,))

    def clear_stopped(self, run_id: str, tool_call_id: str, by: BackgroundStopper) -> CommittedMutation[None]:
        """Undo a stopper whose stop request reached no running command."""
        now = now_ms()
        with self.database.transaction() as connection:
            row = connection.execute(
                "SELECT session_id FROM background_tasks WHERE tool_call_id = ? AND run_id = ? AND stopped_by = ?",
                (tool_call_id, run_id, by),
            ).fetchone()
            if row is None:
                return CommittedMutation(None, ())
            connection.execute("UPDATE background_tasks SET stopped_by = NULL WHERE tool_call_id = ?", (tool_call_id,))
            event = self.changed_event(connection, run_id, row["session_id"], tool_call_id, now)
        return CommittedMutation(None, (event,))

    def record_model_delivery(self, run_id: str, model_attempt_id: str) -> CommittedMutation[None]:
        """Receipt for results that a successfully accepted model request carried.

        A failed, canceled or merely prepared request delivers nothing, so the
        next request shows the same results again.
        """
        from eidos_runtime.persistence.context_snapshots import ContextSnapshotRepository

        snapshot = ContextSnapshotRepository(self.database).read_for_model_attempt(model_attempt_id)
        if snapshot is None:
            return CommittedMutation(None, ())
        ids = sorted({value for section in snapshot.model_context
                      for value in (section.get("backgroundTaskIds") or []) if isinstance(value, str)})
        if not ids:
            return CommittedMutation(None, ())
        now = now_ms()
        events: list[dict[str, object]] = []
        with self.database.transaction() as connection:
            attempt = connection.execute(
                "SELECT 1 FROM model_attempts a JOIN steps s ON s.id=a.step_id JOIN runs r ON r.id=s.run_id "
                "WHERE a.id=? AND s.run_id=? AND a.status='completed' AND r.cancel_requested_at IS NULL",
                (model_attempt_id, run_id),
            ).fetchone()
            if attempt is None:
                return CommittedMutation(None, ())
            for tool_call_id in ids:
                row = connection.execute(
                    "SELECT session_id FROM background_tasks WHERE tool_call_id = ? AND run_id = ? AND observed_at IS NULL",
                    (tool_call_id, run_id),
                ).fetchone()
                if row is None:
                    continue
                connection.execute(
                    "UPDATE background_tasks SET observed_at = ?, observed_via = 'notice' WHERE tool_call_id = ?",
                    (now, tool_call_id),
                )
                events.append(self.changed_event(connection, run_id, row["session_id"], tool_call_id, now))
        return CommittedMutation(None, tuple(events))

    def set_waiting(self, run_id: str, waiting: bool) -> CommittedMutation[bool]:
        """Enter or leave the completion wait; Desktop shows it on the Run."""
        now = now_ms()
        value = "background_tasks" if waiting else None
        with self.database.transaction() as connection:
            updated = connection.execute(
                "UPDATE runs SET waiting_for = ?, updated_at = ? WHERE id = ? AND waiting_for IS NOT ?",
                (value, now, run_id, value),
            ).rowcount
            if not updated:
                return CommittedMutation(False, ())
            session_id = connection.execute("SELECT session_id FROM runs WHERE id = ?", (run_id,)).fetchone()[0]
            event = append_event(connection, EventType.RUN_UPDATED, now,
                {"reason": "background_wait_started" if waiting else "background_wait_finished"},
                session_id=session_id, run_id=run_id)
        return CommittedMutation(True, (event,))

    # ---- reads ----

    def has_undelivered(self, run_id: str) -> bool:
        with self.database.lock:
            return self.has_undelivered_in_connection(self.database.connection(), run_id)

    def awaited_shell_sessions(self, run_id: str) -> dict[str, str]:
        """Shell session id to ToolCall id for commands whose result has not arrived."""
        with self.database.lock:
            rows = self.database.connection().execute(
                f"""SELECT b.tool_call_id, json_extract(t.result_json, '$.data.sessionId') AS shell_session_id
                    {_TASK_FROM}
                    WHERE b.run_id = ? AND b.leader_exited_at IS NULL
                      AND json_extract(t.result_json, '$.data.executionStatus') = 'running'""",
                (run_id,),
            ).fetchall()
        return {str(row["shell_session_id"]): str(row["tool_call_id"]) for row in rows if row["shell_session_id"]}

    def pending_input_count(self, run_id: str) -> int:
        with self.database.lock:
            return int(self.database.connection().execute(
                "SELECT COUNT(*) FROM input_mailbox WHERE run_id = ? AND status = 'pending'", (run_id,),
            ).fetchone()[0])

    def is_running_shell_call(self, run_id: str, tool_call_id: str) -> bool:
        """A run_shell ToolCall of this Run whose command has not returned yet."""
        with self.database.lock:
            return self.database.connection().execute(
                """SELECT 1 FROM tool_calls t JOIN items i ON i.id = t.item_id
                   WHERE t.id = ? AND i.run_id = ? AND t.tool_name = 'run_shell' AND t.status = 'running'""",
                (tool_call_id, run_id),
            ).fetchone() is not None

    def running_session_for_output(self, run_id: str, output_call_id: str) -> str | None:
        """Shell session of a still-running background command of this Run, by outputCallId."""
        with self.database.lock:
            row = self.database.connection().execute(
                f"""SELECT json_extract(t.result_json, '$.data.sessionId') AS shell_session_id {_TASK_FROM}
                    WHERE b.run_id = ? AND t.provider_call_id = ? AND b.leader_exited_at IS NULL
                      AND json_extract(t.result_json, '$.data.executionStatus') = 'running'
                    LIMIT 1""",
                (run_id, output_call_id),
            ).fetchone()
        return None if row is None or row["shell_session_id"] is None else str(row["shell_session_id"])

    def owner(self, tool_call_id: str) -> tuple[str, str, str | None]:
        """Run, Session and live Shell session of one background command."""
        with self.database.lock:
            row = self.database.connection().execute(
                f"SELECT b.run_id, b.session_id, t.result_json {_TASK_FROM} WHERE b.tool_call_id = ?",
                (tool_call_id,),
            ).fetchone()
        if row is None:
            raise BackgroundTaskNotFound(tool_call_id)
        data = _data(_result(row))
        shell = data.get("sessionId") if data.get("executionStatus") == "running" else None
        return str(row["run_id"]), str(row["session_id"]), shell if isinstance(shell, str) else None

    def notices(self, run_id: str, *, delivered_limit: int = 8) -> list[BackgroundNotice]:
        """Running and undelivered commands, then the latest delivered ones."""
        with self.database.lock:
            connection = self.database.connection()
            open_rows = connection.execute(
                f"""SELECT {_TASK_COLUMNS} {_TASK_FROM}
                    WHERE b.run_id = ? AND b.observed_at IS NULL
                    ORDER BY b.created_at, b.tool_call_id LIMIT 64""",
                (run_id,),
            ).fetchall()
            delivered_rows = connection.execute(
                f"""SELECT {_TASK_COLUMNS} {_TASK_FROM}
                    WHERE b.run_id = ? AND b.observed_at IS NOT NULL
                    ORDER BY b.observed_at DESC, b.tool_call_id DESC LIMIT ?""",
                (run_id, delivered_limit),
            ).fetchall()
        notices: list[BackgroundNotice] = []
        for row in (*open_rows, *reversed(delivered_rows)):
            result = _result(row)
            data = _data(result)
            status = task_status(result)
            notices.append(BackgroundNotice(
                tool_call_id=row["tool_call_id"],
                shell_session_id=str(data.get("sessionId") or ""),
                intent=row["display_intent"],
                command=_command(row),
                status=status,
                leader_exited=row["leader_exited_at"] is not None,
                leader_exit_code=row["leader_exit_code"],
                stopped_by=row["stopped_by"],
                delivered=row["observed_at"] is not None,
                started_at=row["started_at"],
                ended_at=None if status == "running" else row["item_completed_at"],
                result_json=row["result_json"],
                output_call_id=str(data.get("outputCallId") or row["provider_call_id"]),
            ))
        return notices

    def read(self, tool_call_id: str) -> BackgroundTaskSummary:
        with self.database.lock:
            row = self.database.connection().execute(
                f"SELECT {_TASK_COLUMNS} {_TASK_FROM} WHERE b.tool_call_id = ?", (tool_call_id,),
            ).fetchone()
        if row is None:
            raise BackgroundTaskNotFound(tool_call_id)
        return _summary(row)

    def list_session(self, session_id: str, *, cursor: str | None = None,
                     limit: int = MAX_BACKGROUND_TASK_PAGE) -> BackgroundTaskList:
        """Running commands first, then the rest from newest to oldest."""
        limit = max(1, min(limit, MAX_BACKGROUND_TASK_PAGE))
        with self.database.lock:
            connection = self.database.connection()
            running = [] if cursor is not None else connection.execute(
                f"""SELECT {_TASK_COLUMNS} {_TASK_FROM}
                    WHERE b.session_id = ? AND json_extract(t.result_json, '$.data.executionStatus') = 'running'
                    ORDER BY b.created_at DESC, b.tool_call_id DESC LIMIT ?""",
                (session_id, MAX_BACKGROUND_TASK_PAGE),
            ).fetchall()
            running_count = connection.execute(
                f"""SELECT COUNT(*) {_TASK_FROM}
                    WHERE b.session_id = ? AND json_extract(t.result_json, '$.data.executionStatus') = 'running'""",
                (session_id,),
            ).fetchone()[0]
            after = _decode_cursor(cursor) if cursor is not None else None
            remaining = max(0, limit - len(running))
            finished = connection.execute(
                f"""SELECT {_TASK_COLUMNS} {_TASK_FROM}
                    WHERE b.session_id = ?
                      AND COALESCE(json_extract(t.result_json, '$.data.executionStatus'), 'exited') != 'running'
                      AND (? IS NULL OR b.created_at < ? OR (b.created_at = ? AND b.tool_call_id < ?))
                    ORDER BY b.created_at DESC, b.tool_call_id DESC LIMIT ?""",
                (session_id, after and after[0], after and after[0], after and after[0],
                 after and after[1], remaining + 1),
            ).fetchall()
            waiting = connection.execute(
                "SELECT id FROM runs WHERE session_id = ? AND waiting_for = 'background_tasks' LIMIT 1",
                (session_id,),
            ).fetchone()
        has_more = len(finished) > remaining
        finished = finished[:remaining]
        # Running commands can fill the first page; the cursor then starts
        # the finished ones from the newest.
        next_cursor = None if not has_more else (
            _encode_cursor(finished[-1]["created_at"], finished[-1]["tool_call_id"])
            if finished else _encode_cursor(_LATEST, "")
        )
        return BackgroundTaskList(
            tasks=[_summary(row) for row in (*running, *finished)],
            next_cursor=next_cursor,
            running_count=running_count,
            waiting_run_id=None if waiting is None else str(waiting["id"]),
        )
