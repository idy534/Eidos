"""A bounded outline of a Session's turns, newest first, for read_session.

A turn is one Run: the user's message, the assistant's replies and the tool
calls the Run made. Messages are shortened and tool results are left out; the
model pages an original with read_tool_output. Turns inherited from a fork
come before the Session's own Runs. Memory tool calls are never listed, since
their revocation must keep applying to saved history.
"""

from __future__ import annotations

from datetime import datetime
import json
from typing import Literal

from pydantic import Field

from eidos_runtime.db.database import Repository
from eidos_runtime.db.errors import ResourceNotFoundError
from eidos_runtime.db.mappers import _snapshot_display_arguments
from eidos_runtime.models import EidosFrozenStrictModel
from eidos_runtime.persistence.session_history import HistoryRecord, SessionHistoryRepository

MAX_TURNS_PER_PAGE = 5
MESSAGE_CHARS = 1_500
ARGUMENT_CHARS = 300
# Arguments past this size are not parsed for an outline line.
ARGUMENT_PARSE_BYTES = 64 * 1024
TURN_BYTES = 12 * 1024
_MESSAGES = {"user_message": "user", "assistant_message": "assistant"}


class SessionTurnEntry(EidosFrozenStrictModel):
    kind: Literal["user", "assistant", "tool"]
    item_id: str
    text: str | None = None
    truncated: bool = False
    call_id: str | None = None
    tool_name: str | None = None
    status: str | None = None


class SessionTurn(EidosFrozenStrictModel):
    run_id: str
    started_at: str
    status: str
    entries: tuple[SessionTurnEntry, ...]
    omitted_entries: int = Field(default=0, ge=0)


class SessionTurnPage(EidosFrozenStrictModel):
    session_id: str
    title: str | None
    workspace: str
    # Oldest first within the page; next_cursor pages older turns.
    turns: tuple[SessionTurn, ...]
    next_cursor: str | None


class SessionTurnRepository(Repository):
    def page(self, session_id: str, *, cursor: str | None, limit: int) -> SessionTurnPage:
        """The ``limit`` turns before ``cursor`` (a run ID), or the newest ones.

        Raises ResourceNotFoundError for a deleted Session and ValueError for
        a cursor that is not a turn of this Session.
        """
        if not 1 <= limit <= MAX_TURNS_PER_PAGE:
            raise ValueError("invalid turn limit")
        with self.lock:
            connection = self._connection()
            session = connection.execute(
                "SELECT title, workspace_root FROM sessions WHERE id=?", (session_id,),
            ).fetchone()
            if session is None:
                raise ResourceNotFoundError("session not found")
            inherited = [str(row[0]) for row in connection.execute(
                "SELECT run_id FROM session_history_entries WHERE session_id=? GROUP BY run_id ORDER BY MIN(sequence)",
                (session_id,),
            )]
            own = [str(row[0]) for row in connection.execute(
                "SELECT r.id FROM runs r WHERE r.session_id=? AND EXISTS(SELECT 1 FROM items i WHERE i.run_id=r.id) "
                "ORDER BY r.creation_seq",
                (session_id,),
            )]
        runs = inherited + own
        end = len(runs) if cursor is None else runs.index(cursor)
        selected = runs[max(0, end - limit):end]
        forked = set(inherited)
        own_selected = [run_id for run_id in selected if run_id not in forked]
        turns: dict[str, SessionTurn] = {}
        for run_id, (created_at, status, items) in _group(SessionHistoryRepository(self.database).run_records(
            session_id, [run_id for run_id in selected if run_id in forked],
        )).items():
            turns[run_id] = _turn(run_id, created_at, status, items)
        if own_selected:
            marks = ",".join("?" for _ in own_selected)
            with self.lock:
                connection = self._connection()
                run_rows = connection.execute(
                    f"SELECT id, status, created_at FROM runs WHERE id IN ({marks})", own_selected,
                ).fetchall()
                rows = connection.execute(
                    f"""
                    SELECT i.id, i.run_id, i.kind, i.status, substr(i.content, 1, ?) AS content,
                           length(i.content) AS length, t.provider_call_id, t.tool_name, t.status AS tool_status,
                           CASE WHEN length(t.arguments_json) <= ? THEN t.arguments_json END AS arguments
                    FROM items i LEFT JOIN tool_calls t ON t.item_id=i.id
                    WHERE i.run_id IN ({marks}) ORDER BY i.creation_seq
                    """,
                    (MESSAGE_CHARS + 1, ARGUMENT_PARSE_BYTES, *own_selected),
                ).fetchall()
            for run in run_rows:
                turns[run["id"]] = _turn(run["id"], run["created_at"], run["status"], [
                    _ItemView(
                        item_id=row["id"], kind=row["kind"], status=row["status"], content=row["content"],
                        length=row["length"], call_id=row["provider_call_id"], tool_name=row["tool_name"],
                        tool_status=row["tool_status"], arguments=row["arguments"],
                    )
                    for row in rows if row["run_id"] == run["id"]
                ])
        return SessionTurnPage(
            session_id=session_id,
            title=session["title"],
            workspace=session["workspace_root"],
            turns=tuple(turns[run_id] for run_id in selected if run_id in turns),
            next_cursor=selected[0] if end - len(selected) > 0 else None,
        )


class _ItemView(EidosFrozenStrictModel):
    item_id: str
    kind: str
    status: str
    content: str | None
    length: int | None
    call_id: str | None
    tool_name: str | None
    tool_status: str | None
    arguments: str | None


def _group(records: tuple[HistoryRecord, ...]) -> dict[str, tuple[int, str, list[_ItemView]]]:
    """Inherited records by Run: its start time, status and items in history order."""
    groups: dict[str, tuple[int, str, list[_ItemView]]] = {}
    for record in records:
        item, tool = record.item, record.item.tool_call
        content = item.content
        _, _, views = groups.setdefault(record.run.id, (record.run.created_at, record.run.status, []))
        views.append(_ItemView(
            item_id=item.id, kind=item.kind, status=item.status,
            content=content[:MESSAGE_CHARS + 1] if content is not None else None,
            length=len(content) if content is not None else None,
            call_id=tool.provider_call_id if tool else None, tool_name=tool.tool_name if tool else None,
            tool_status=tool.status if tool else None,
            arguments=tool.arguments_json if tool and len(tool.arguments_json or "") <= ARGUMENT_PARSE_BYTES else None,
        ))
    return groups


def _turn(run_id: str, created_at: int, status: str, items: list[_ItemView]) -> SessionTurn:
    entries = [entry for entry in map(_entry, items) if entry is not None]
    final_reply = next((index for index in range(len(entries) - 1, -1, -1) if entries[index].kind == "assistant"), None)
    budget = TURN_BYTES - (_size(entries[final_reply]) if final_reply is not None else 0)
    kept: list[SessionTurnEntry] = []
    omitted = 0
    for index, entry in enumerate(entries):
        if index == final_reply:
            kept.append(entry)
            continue
        size = _size(entry)
        if entry.kind == "user" or size <= budget:
            kept.append(entry)
            budget -= size
        else:
            omitted += 1
    return SessionTurn(
        run_id=run_id,
        started_at=datetime.fromtimestamp(created_at / 1000).isoformat(timespec="minutes"),
        status=status,
        entries=tuple(kept),
        omitted_entries=omitted,
    )


def _entry(item: _ItemView) -> SessionTurnEntry | None:
    if item.kind in _MESSAGES:
        if not item.content:
            return None
        return SessionTurnEntry(
            kind=_MESSAGES[item.kind], item_id=item.item_id,
            text=item.content[:MESSAGE_CHARS], truncated=(item.length or 0) > MESSAGE_CHARS,
        )
    if item.tool_name is None or item.call_id is None or item.tool_name.startswith("memory_"):
        return None
    arguments = None
    if item.arguments is not None:
        arguments = _snapshot_display_arguments({"toolName": item.tool_name, "argumentsJson": item.arguments})
        if arguments is None:
            arguments = item.arguments
    truncated = arguments is not None and len(arguments) > ARGUMENT_CHARS
    return SessionTurnEntry(
        kind="tool", item_id=item.item_id, call_id=item.call_id, tool_name=item.tool_name,
        status=item.tool_status or item.status,
        text=arguments[:ARGUMENT_CHARS] if arguments is not None else None, truncated=truncated,
    )


def _size(entry: SessionTurnEntry) -> int:
    return len(json.dumps(entry.model_dump(exclude_defaults=True), ensure_ascii=False).encode("utf-8"))


__all__ = ["MAX_TURNS_PER_PAGE", "SessionTurn", "SessionTurnEntry", "SessionTurnPage", "SessionTurnRepository"]
