from __future__ import annotations

from eidos_runtime.domain.tool_content import ToolContentSnapshot
from eidos_runtime.domain.hooks import HookOutput, HookPendingEvent
from eidos_runtime.persistence.hooks import HookRepository
from eidos_runtime.model.context_projection import model_result_json

import hashlib
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
from typing import Callable, Literal
import uuid

from pydantic import Field, JsonValue, TypeAdapter
from eidos_runtime.model.replay import ModelResponseReplay

from eidos_runtime.domain.approval_policy import ApprovalReview
from eidos_runtime.db.database import (
    CommittedMutation,
    Repository,
    WorkspaceIdentity,
    canonical_hash as _canonical_hash,
    now_ms as _now_ms,
)
from eidos_runtime.db.errors import (
    InvalidRunStateError,
    RunCompletionDeferred,
    ResourceNotFoundError,
    StorageError,
    WorkspaceIdentityChangedError,
)
from eidos_runtime.db.events import append_event
from eidos_runtime.db.mappers import (
    _bounded_canonical_json,
    _item_from_row,
    _model_attempt_from_row,
    _run_from_row,
)
from eidos_runtime.db.transitions import (
    resolve_approval_and_transition,
    transition_run,
    transition_segments,
)
from eidos_runtime.db.repositories.workspace import execution_workspace_for_session
from eidos_runtime.workspace.recorded_identity import current_workspace_identity
from eidos_runtime.file_limits import MAX_PATCH_ARGUMENT_BYTES
from eidos_runtime.model.client import ModelUsage
from eidos_runtime.model.retry import ModelRetryRecord
from eidos_runtime.model.instructions import InstructionResolver
from eidos_runtime.persistence.step_snapshots import read_step_snapshot, store_step_snapshot
from eidos_runtime.models import EidosFrozenStrictModel
from eidos_runtime.domain.collaboration import ACTIVE_STATUSES, CollaborationState
from eidos_runtime.runtime.contracts import ProgressSignature
from eidos_runtime.runtime.protocol_diagnostics import (
    ProtocolDiagnostic,
    serialize_protocol_diagnostic,
)
from eidos_runtime.runtime.resolution import (
    RuleResolutionSnapshot,
    RunResolutionSnapshot,
    StepResolutionSnapshot,
    canonical_json,
    canonical_sha256,
    create_step_resolution_snapshot,
)
from eidos_runtime.runtime.state_machine import (
    ApprovalStatus,
    EventType,
    RunStatus,
    SegmentStatus,
    StepStatus,
    ToolCallStatus,
    ensure_transition,
)


_RECONCILIATION_CODES = frozenset({
    "file_commit_uncertain", "outcome_unknown", "timeout", "tool_timeout",
    "interrupted",
    "background_process", "output_capture_failed",
    "workspace_change_manifest_incomplete", "shell_resource_limit_exceeded",
})
_RECONCILIATION_INTENT_STATUSES = ("running", "uncertain", "interrupted")
_WORKSPACE_REFRESH_WORKSPACE_TOOLS = frozenset({
    "apply_patch", "write_file", "delete_file",
})
_EIDOS_STATE_TOOLS = frozenset({"skill_create", "skill_install"})


def _is_utf8_continuation_byte(value: int) -> bool:
    return (value & 0xC0) == 0x80


def _result_reconciliation_required(
    result: dict[str, object], *, tool_name: str | None = None
) -> bool:
    """Return the durable reconciliation fact from a tool result.

    Current canonical results carry this fact at the envelope top level. A
    nested field is accepted only for historical compatibility. Legacy
    results without either field keep the old conservative inference.
    """
    if "reconciliationRequired" in result:
        value = result["reconciliationRequired"]
        return value if isinstance(value, bool) else True
    data = result.get("data")
    if isinstance(data, dict) and "reconciliationRequired" in data:
        value = data["reconciliationRequired"]
        return value if isinstance(value, bool) else True
    if tool_name == "run_shell" and isinstance(data, dict):
        exit_code = data.get("exitCode")
        if (
            data.get("termination") == "exit"
            and isinstance(exit_code, int)
            and not isinstance(exit_code, bool)
        ):
            return False
    return (
        result.get("code") in _RECONCILIATION_CODES
        or (
            result.get("sideEffectsMayExist") is True
            and result.get("outcome") != "success"
        )
    )


def _reconciliation_intent_scope(
    tool_name: object, provenance_json: object, preconditions_json: object = None,
) -> str:
    """Classify an unresolved intent using persisted tool metadata.

    Refresh can verify Workspace mutations. Other origins stay unknown or
    external so a refresh cannot accidentally clear their barrier.
    """
    provenance_kind: str | None = None
    if isinstance(provenance_json, str):
        try:
            provenance = json.loads(provenance_json)
        except (TypeError, json.JSONDecodeError):
            provenance = None
        if isinstance(provenance, dict):
            kind = provenance.get("kind")
            if isinstance(kind, str):
                provenance_kind = kind
    if provenance_kind == "mcp":
        return "external"
    if tool_name in _WORKSPACE_REFRESH_WORKSPACE_TOOLS:
        if isinstance(preconditions_json, str):
            try:
                preconditions = json.loads(preconditions_json)
            except (TypeError, json.JSONDecodeError):
                return "unknown"
            if not isinstance(preconditions, dict):
                return "unknown"
            if preconditions.get("mutationScope") == "external_file":
                return "external"
            if preconditions.get("mutationScope") not in {None, "workspace"}:
                return "unknown"
        return "workspace"
    if provenance_kind == "skill" or tool_name in _EIDOS_STATE_TOOLS:
        return "eidos_state"
    return "unknown"


_TRANSPORT_TERMINAL_REASONS = frozenset({
    "retry_window_exhausted", "retry_budget_exhausted",
    "non_retryable_error", "unsafe_stream_progress",
})


def _previous_group_attempt(
    connection: sqlite3.Connection, group_id: str, attempt_id: str,
) -> str | None:
    row = connection.execute(
        "SELECT id FROM model_attempts WHERE request_group_id = ? AND id != ? "
        "ORDER BY ordinal DESC LIMIT 1", (group_id, attempt_id),
    ).fetchone()
    return row["id"] if row is not None else None


def _append_model_retry_event(
    connection: sqlite3.Connection,
    attempt_id: str,
    run_id: str,
    status: str,
    decision: dict[str, object] | None,
    now: int,
    *,
    previous_attempt_id: str | None = None,
) -> None:
    """Write the display event for a provider retry in the same transaction as the Attempt."""
    row = connection.execute(
        "SELECT a.request_group_id, a.retry_index, a.retry_deadline_at, a.model_id, "
        "a.configured_provider_id, r.session_id FROM model_attempts a "
        "JOIN steps s ON s.id = a.step_id JOIN runs r ON r.id = s.run_id WHERE a.id = ?",
        (attempt_id,),
    ).fetchone()
    if row is None:
        return
    group_id = row["request_group_id"] or attempt_id
    retry_index = int(row["retry_index"])
    decision = decision or {}
    payload: dict[str, object]
    if status == "running":
        new_status, shown_index, source = "requesting", retry_index, previous_attempt_id
        next_retry_at = None
    elif status == "failed" and decision.get("retry") is True and decision.get("reason") == "transport_retry":
        new_status, shown_index, source = "waiting", retry_index + 1, attempt_id
        next_retry_at = decision.get("nextRetryAt")
    elif status == "failed" and decision.get("reason") in _TRANSPORT_TERMINAL_REASONS:
        if retry_index == 0:
            return
        # An exhausted budget fails with the retryable cause itself; a different,
        # non-retryable final error keeps the cause that triggered the retries.
        exhausted = decision.get("reason") in {"retry_window_exhausted", "retry_budget_exhausted"}
        new_status, shown_index = "failed", retry_index
        source = attempt_id if exhausted else _previous_group_attempt(connection, group_id, attempt_id)
        next_retry_at = None
    elif status in {"completed", "failed"} and retry_index > 0 and decision.get("reason") != "canceled":
        new_status, shown_index = "recovered", retry_index
        source = _previous_group_attempt(connection, group_id, attempt_id)
        next_retry_at = None
    else:
        return
    facts = {}
    if source is not None:
        prior = connection.execute(
            "SELECT retry_decision_json, http_status FROM model_attempts WHERE id = ?", (source,),
        ).fetchone()
        if prior is not None and prior["retry_decision_json"]:
            facts = json.loads(prior["retry_decision_json"])
    if new_status == "waiting" or source == attempt_id:
        facts = decision
    cause = facts.get("cause")
    if not isinstance(cause, str):
        return
    http_status = facts.get("httpStatus")
    started = connection.execute(
        "SELECT started_at FROM model_attempts WHERE id = ?", (group_id,),
    ).fetchone()
    deadline = decision.get("deadlineAt") or facts.get("deadlineAt") or row["retry_deadline_at"]
    payload = {
        "requestGroupId": group_id,
        "startedAt": started["started_at"] if started is not None else now,
        "status": new_status,
        "retryIndex": shown_index,
        "cause": cause,
        "httpStatus": http_status if isinstance(http_status, int) else None,
        "retryAfterApplied": facts.get("retryAfterApplied") is True,
        "nextRetryAt": next_retry_at if isinstance(next_retry_at, int) else None,
        "deadlineAt": deadline if isinstance(deadline, int) else None,
        "providerId": (row["configured_provider_id"] or None) and row["configured_provider_id"][:128],
        "modelId": (row["model_id"] or None) and row["model_id"][:128],
    }
    append_event(
        connection, EventType.MODEL_RETRY_CHANGED, now,
        {key: value for key, value in payload.items() if value is not None},
        session_id=row["session_id"], run_id=run_id,
    )


def _attempt_metadata(
    connection: sqlite3.Connection,
    run_id: str,
) -> tuple[
    str | None, str | None, str | None, str | None, float | None
]:
    row = connection.execute(
        "SELECT model_profile_json FROM runs WHERE id = ?",
        (run_id,),
    ).fetchone()
    if row is None:
        return None, None, None, None, None
    try:
        profile = json.loads(row["model_profile_json"])
        return (
            None,
            profile.get("provider_id"),
            profile.get("wire_api"),
            profile.get("model_id"),
            profile.get("request_timeout_seconds"),
        )
    except (KeyError, TypeError, json.JSONDecodeError):
        raise StorageError("run_model_config_invalid") from None


class ToolOutputPage(EidosFrozenStrictModel):
    call_id: str
    stream: Literal["stdout", "stderr", "result", "context", "arguments"]
    content: str
    # The adapter scans this complete persisted stream before exposing the
    # bounded page. This field stays inside the Runtime repository boundary.
    source_content: str = Field(exclude=True, repr=False)
    start_byte: int
    end_byte: int
    total_bytes: int
    has_more_before: bool
    has_more_after: bool
    raw_truncated: bool | None
    raw_omitted_bytes: int | None
    output_complete: bool | None = None
    output_revision: int | None = None


class ToolOutputReadError(LookupError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def _output_page(
    call_id: str, stream: Literal["stdout", "stderr", "result", "context", "arguments"], content: str,
    offset_bytes: int, max_bytes: int, from_end: bool, *,
    raw_truncated: bool | None, raw_omitted_bytes: int | None, output_complete: bool | None,
) -> ToolOutputPage:
    encoded = content.encode("utf-8")
    total_bytes = len(encoded)
    if from_end:
        start_byte = max(0, total_bytes - max_bytes)
        while start_byte < total_bytes and _is_utf8_continuation_byte(encoded[start_byte]):
            start_byte += 1
    else:
        if offset_bytes > total_bytes:
            raise ToolOutputReadError("invalid_output_offset")
        # A caller cannot see byte boundaries, so an offset inside a character
        # starts the page at that character instead of failing. Moving back
        # skips nothing; the page reports its actual startByte.
        start_byte = offset_bytes
        while start_byte > 0 and start_byte < total_bytes and _is_utf8_continuation_byte(encoded[start_byte]):
            start_byte -= 1
    end_byte = min(total_bytes, start_byte + max_bytes)
    while end_byte > start_byte and end_byte < total_bytes and _is_utf8_continuation_byte(encoded[end_byte]):
        end_byte -= 1
    return ToolOutputPage(
        call_id=call_id, stream=stream, content=encoded[start_byte:end_byte].decode("utf-8"),
        source_content=content, start_byte=start_byte, end_byte=end_byte, total_bytes=total_bytes,
        has_more_before=start_byte > 0, has_more_after=end_byte < total_bytes,
        raw_truncated=raw_truncated, raw_omitted_bytes=raw_omitted_bytes, output_complete=output_complete,
    )


class ExecutionRepository(Repository):

    def read_item(self, item_id: str) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                "SELECT * FROM items WHERE id = ?", (item_id,)
            ).fetchone()
            if row is None:
                raise ResourceNotFoundError("item not found")
            tool_row = self._connection().execute(
                "SELECT * FROM tool_calls WHERE item_id = ?", (item_id,)
            ).fetchone()
            review_json: str | None = None
            if tool_row is not None and tool_row["approval_status"] is not None:
                review_row = self._connection().execute(
                    """
                    SELECT review_json FROM approvals
                    WHERE item_id = ? AND review_json IS NOT NULL
                    ORDER BY COALESCE(decided_at, created_at) DESC, id DESC
                    LIMIT 1
                    """,
                    (item_id,),
                ).fetchone()
                if review_row is not None:
                    review_json = review_row["review_json"]
        return _item_from_row(row, tool_row, approval_review_json=review_json)

    def read_tool_output(
        self,
        run_id: str,
        *,
        tool_call_id: str,
        stream: Literal["stdout", "stderr", "result", "context", "arguments"],
        offset_bytes: int,
        max_bytes: int,
        from_end: bool,
        live_output_reader: Callable[[str], dict[str, object]] | None = None,
        item_id: str | None = None,
        output_revision: int | None = None,
        source_session_id: str | None = None,
        reference_index: int | None = None,
    ) -> ToolOutputPage:
        """Page saved output. ``source_session_id`` reads a message, or a saved
        result or arguments, of another Session; the caller has already
        authorized it. ``reference_index`` selects a pasted text attached to a
        context user message."""
        if stream not in {"stdout", "stderr", "result", "context", "arguments"}:
            raise ToolOutputReadError("invalid_output_stream")
        if reference_index is not None and (stream != "context" or source_session_id is not None):
            raise ToolOutputReadError("tool_output_not_available")
        if (
            offset_bytes < 0
            or max_bytes < 4
            or max_bytes > 16 * 1024
        ):
            raise ToolOutputReadError("invalid_output_range")
        if tool_call_id.startswith("hook:"):
            if item_id is not None or stream in {"context", "arguments"}:
                raise ToolOutputReadError("tool_output_not_available")
            with self.lock:
                row = self._connection().execute(
                    "SELECT h.output_json,h.result_json FROM hook_invocations h "
                    "JOIN runs source ON source.id=h.run_id JOIN runs current ON current.id=? "
                    "WHERE h.id=? AND source.session_id=current.session_id",
                    (run_id, tool_call_id.removeprefix("hook:")),
                ).fetchone()
            if row is None or row["output_json"] is None:
                raise ToolOutputReadError("tool_output_not_available")
            output = HookOutput.model_validate_json(row["output_json"])
            content = row["result_json"] or "{}" if stream == "result" else getattr(output, stream)
            return _output_page(tool_call_id, stream, content, offset_bytes, max_bytes, from_end,
                raw_truncated=output.raw_truncated, raw_omitted_bytes=output.raw_omitted_bytes,
                output_complete=not output.raw_truncated)
        if source_session_id is not None and stream not in {"context", "result", "arguments"}:
            raise ToolOutputReadError("tool_output_not_available")
        if stream == "context":
            with self.lock:
                if source_session_id is not None:
                    row = self._connection().execute(
                        "SELECT content FROM items WHERE session_id=? AND id=? "
                        "AND kind IN ('user_message','assistant_message')",
                        (source_session_id, item_id or tool_call_id),
                    ).fetchone()
                    current = {"session_id": source_session_id}
                else:
                    row = self._connection().execute(
                        "SELECT i.kind, i.content, i.input_references_json FROM items i JOIN runs r ON r.session_id=i.session_id "
                        "WHERE r.id=? AND i.id=? AND i.kind IN ('user_message','assistant_message')",
                        (run_id, item_id or tool_call_id),
                    ).fetchone()
                    current = self._connection().execute("SELECT session_id FROM runs WHERE id=?", (run_id,)).fetchone()
            if row is not None:
                content = row["content"] or ""
                if reference_index is not None:
                    references = json.loads(row["input_references_json"] or "[]")
                    content = self._pasted_text(row["kind"], [value["id"] for value in references], reference_index)
            elif current is not None:
                from eidos_runtime.persistence.session_history import SessionHistoryRepository
                record = SessionHistoryRepository(self.database).item_record(current["session_id"], item_id or tool_call_id)
                if record is None or record.item.kind not in {"user_message", "assistant_message"}:
                    raise ToolOutputReadError("tool_output_not_available")
                content = record.item.content or ""
                if reference_index is not None:
                    content = self._pasted_text(record.item.kind, [value.id for value in record.item.references], reference_index)
            else:
                raise ToolOutputReadError("tool_output_not_available")
            return _output_page(tool_call_id, stream, content, offset_bytes, max_bytes, from_end,
                                raw_truncated=None, raw_omitted_bytes=None, output_complete=True)
        if stream in {"result", "arguments"}:
            content = self._historical_context_result(
                run_id, tool_call_id, item_id, arguments=stream == "arguments", session_id=source_session_id,
            )
            return _output_page(tool_call_id, stream, content, offset_bytes, max_bytes, from_end,
                                raw_truncated=None, raw_omitted_bytes=None, output_complete=True)
        with self.lock:
            connection = self._connection()
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if run is None:
                raise ToolOutputReadError("tool_output_not_available")
            rows = connection.execute(
                """
                SELECT tool_calls.provider_call_id, tool_calls.result_json, items.run_id
                FROM tool_calls
                JOIN items ON items.id = tool_calls.item_id
                WHERE items.session_id = ?
                  AND tool_calls.provider_call_id = ?
                  AND tool_calls.tool_name = 'run_shell'
                  AND items.kind = 'command_execution'
                  AND items.status IN ('in_progress', 'completed', 'failed', 'canceled')
                  AND tool_calls.status IN ('running', 'completed', 'failed', 'canceled')
                  AND tool_calls.result_json IS NOT NULL
                  AND (? IS NULL OR items.id = ?)
                ORDER BY tool_calls.creation_seq ASC
                LIMIT 2
                """,
                (run["session_id"], tool_call_id, item_id, item_id),
            ).fetchall()
        if not rows:
            raise ToolOutputReadError("tool_output_not_available")
        if len(rows) > 1:
            raise ToolOutputReadError("ambiguous_tool_call")
        try:
            result = json.loads(rows[0]["result_json"])
        except (TypeError, json.JSONDecodeError):
            raise ToolOutputReadError("output_unavailable") from None
        data = result.get("data") if isinstance(result, dict) else None
        if isinstance(data, dict) and data.get("executionStatus") == "running":
            session_id = data.get("sessionId")
            if live_output_reader is None or rows[0]['run_id'] != run_id or not isinstance(session_id, str):
                raise ToolOutputReadError("tool_output_not_available")
            try:
                observed = live_output_reader(session_id)
            except LookupError:
                raise ToolOutputReadError("tool_output_not_available") from None
            data = observed.get('data')
            if offset_bytes and isinstance(data, dict) and data.get("truncated") and output_revision is None:
                raise ToolOutputReadError("output_snapshot_changed")
        revision = data.get("outputRevision") if isinstance(data, dict) else None
        if revision is not None and (
            isinstance(revision, bool) or not isinstance(revision, int)
            or not 0 <= revision <= 9_007_199_254_740_991
        ):
            raise ToolOutputReadError("output_unavailable")
        if output_revision is not None and output_revision != revision:
            raise ToolOutputReadError("output_snapshot_changed")
        content = data.get(stream) if isinstance(data, dict) else None
        if not isinstance(content, str):
            raise ToolOutputReadError("output_unavailable")
        output_complete = data.get("outputComplete") if isinstance(data, dict) else None
        if output_complete is not None and not isinstance(output_complete, bool):
            raise ToolOutputReadError("output_unavailable")
        raw_truncated = data.get("truncated") if isinstance(data, dict) else None
        if raw_truncated is not None and not isinstance(raw_truncated, bool):
            raise ToolOutputReadError("output_unavailable")
        raw_omitted_bytes = data.get("omittedBytes") if isinstance(data, dict) else None
        if raw_omitted_bytes is not None and (
            isinstance(raw_omitted_bytes, bool)
            or not isinstance(raw_omitted_bytes, int)
            or raw_omitted_bytes < 0
            or raw_omitted_bytes > 9_007_199_254_740_991
        ):
            raise ToolOutputReadError("output_unavailable")
        page = _output_page(str(rows[0]["provider_call_id"]), stream, content,
                            offset_bytes, max_bytes, from_end, raw_truncated=raw_truncated,
                            raw_omitted_bytes=raw_omitted_bytes, output_complete=output_complete)
        return page.model_copy(update={"output_revision": revision})

    def _pasted_text(self, kind: str, reference_ids: list[str], reference_index: int) -> str:
        """Saved text of the pasted reference at a 1-based message position."""
        if kind != "user_message" or not 1 <= reference_index <= len(reference_ids):
            raise ToolOutputReadError("tool_output_not_available")
        from eidos_runtime.persistence.input_context import InputContextRepository
        try:
            snapshot = InputContextRepository(self.database).read(reference_ids[reference_index - 1])
        except ValueError:
            raise ToolOutputReadError("tool_output_not_available") from None
        # Other kinds keep their own projection rules (an agent definition
        # body, for example, belongs only to the child Run). Messages copied
        # from another Session are paged after their own turn.
        if snapshot.reference.kind not in {"text", "history"}:
            raise ToolOutputReadError("tool_output_not_available")
        return snapshot.text

    def _historical_context_result(
        self, run_id: str, call_id: str, item_id: str | None, *, arguments: bool = False, session_id: str | None = None,
    ) -> str:
        """The saved result, or with ``arguments`` the saved call arguments, in
        the Run's Session or the given ``session_id``."""
        with self.lock:
            connection = self._connection()
            run = connection.execute("SELECT session_id FROM runs WHERE id=?", (run_id,)).fetchone()
            if run is None:
                raise ToolOutputReadError("tool_output_not_available")
            if session_id is not None:
                run = {"session_id": session_id}
            rows = connection.execute("""
                SELECT t.tool_name, COALESCE(t.result_json,t.model_result_json) AS result_json,
                       t.arguments_json
                FROM tool_calls t JOIN items i ON i.id=t.item_id
                WHERE i.session_id=? AND t.provider_call_id=? AND (? IS NULL OR i.id=?)
                  AND i.status IN ('completed','failed','canceled')
                  AND t.status IN ('completed','failed','canceled')
                ORDER BY t.creation_seq LIMIT 2
            """, (run["session_id"], call_id, item_id, item_id)).fetchall()
            if len(rows) > 1:
                raise ToolOutputReadError("ambiguous_tool_call")
            if rows:
                if arguments:
                    if rows[0]["tool_name"].startswith("memory_") or not isinstance(rows[0]["arguments_json"], str):
                        raise ToolOutputReadError("tool_output_not_available")
                    return str(rows[0]["arguments_json"])
                if rows[0]["tool_name"].startswith("memory_") or not isinstance(rows[0]["result_json"], str):
                    raise ToolOutputReadError("tool_output_not_available")
                return model_result_json(str(rows[0]["result_json"]))
            if item_id is not None:
                from eidos_runtime.persistence.session_history import SessionHistoryRepository
                records = SessionHistoryRepository(self.database).verification_records(run["session_id"], {item_id})
                if records:
                    record = records[0]
                    tool = record.item.tool_call
                    if (tool is not None and not tool.tool_name.startswith("memory_") and tool.provider_call_id == call_id
                            and tool.status in {"completed", "failed", "canceled"}):
                        value = tool.arguments_json if arguments else tool.result_json or record.model_result_json
                        if isinstance(value, str):
                            return value if arguments else model_result_json(value)
        raise ToolOutputReadError("tool_output_not_available")

    def get_user_item(self, run_id: str) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT * FROM items
                WHERE run_id = ? AND kind = 'user_message'
                ORDER BY ordinal ASC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("user item not found")
        return _item_from_row(row, None)

    def workspace_for_run(self, run_id: str) -> WorkspaceIdentity:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT snap.snapshot_json, r.session_id
                FROM run_resolution_snapshots snap JOIN runs r ON r.id = snap.run_id
                WHERE snap.run_id = ?
                """,
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("run resolution snapshot not found")
        try:
            snapshot = RunResolutionSnapshot.model_validate_json(
                row["snapshot_json"]
            )
        except (TypeError, ValueError):
            raise StorageError("run_resolution_snapshot_invalid") from None
        identity = snapshot.workspace_identity
        workspace = WorkspaceIdentity(
            root_id=identity.root_id or "",
            additional_roots=tuple(WorkspaceIdentity(
                root_id=root.root_id or "", path=Path(root.path), device=root.device,
                inode=root.inode, owner=root.owner, git_dir=Path(root.git_dir) if root.git_dir else None,
                git_common_dir=Path(root.git_common_dir) if root.git_common_dir else None,
                git_dir_identity=root.git_dir_identity,
                git_common_identity=root.git_common_identity,
            ) for root in (identity.additional_roots or ())),
            path=Path(identity.path),
            device=identity.device,
            inode=identity.inode,
            owner=identity.owner,
            git_dir=Path(identity.git_dir) if identity.git_dir is not None else None,
            git_common_dir=(
                Path(identity.git_common_dir)
                if identity.git_common_dir is not None
                else None
            ),
            git_dir_identity=identity.git_dir_identity,
            git_common_identity=identity.git_common_identity,
        )
        # The snapshot may predate a restart that renumbered the volume.
        workspace = current_workspace_identity(workspace)
        roots = (workspace, *workspace.additional_roots)
        if not any(
            (root.git_dir is not None and root.git_dir_identity is None)
            or (root.git_common_dir is not None and root.git_common_identity is None)
            for root in roots
        ):
            return workspace
        # Older Run snapshots lack Git directory identities. Reuse only the
        # migrated Session's persisted identity for the exact same binding.
        with self.lock:
            try:
                saved = execution_workspace_for_session(self._connection(), row["session_id"])
            except (StorageError, WorkspaceIdentityChangedError):
                return workspace

        def pin(root: WorkspaceIdentity) -> WorkspaceIdentity:
            for candidate in (saved, *saved.additional_roots):
                binding = replace(
                    candidate,
                    git_dir_identity=root.git_dir_identity,
                    git_common_identity=root.git_common_identity,
                    additional_roots=(),
                )
                if binding == replace(root, additional_roots=()):
                    return replace(
                        root,
                        git_dir_identity=root.git_dir_identity or candidate.git_dir_identity,
                        git_common_identity=root.git_common_identity or candidate.git_common_identity,
                    )
            return root

        return replace(pin(workspace), additional_roots=tuple(pin(root) for root in workspace.additional_roots))

    def workspace_for_session(self, session_id: str) -> WorkspaceIdentity:
        with self.lock:
            return execution_workspace_for_session(self._connection(), session_id)

    def increment_model_step(
        self,
        run_id: str,
        *,
        tool_snapshot: dict[str, object] | None = None,
        rule_resolution_snapshot: RuleResolutionSnapshot | None = None,
        resolution_snapshot: StepResolutionSnapshot | None = None,
    ) -> int:
        if (rule_resolution_snapshot is None) != (resolution_snapshot is None):
            raise ValueError("resolution snapshots must be provided together")
        if tool_snapshot is None:
            empty_hash = canonical_sha256({"definitions": [], "contracts": {}})
            tool_snapshot = {
                "schemaVersion": 1,
                "availableNames": [],
                "directNames": [],
                "deferredNames": [],
                "activatedNames": [],
                "specHashes": {},
                "definitionsHash": empty_hash,
                "toolSetHash": canonical_sha256({
                    "availableNames": [],
                    "directNames": [],
                    "deferredNames": [],
                    "activatedNames": [],
                    "specHashes": [],
                    "definitionsHash": empty_hash,
                }),
            }
        tool_snapshot_json = (
            _bounded_canonical_json(tool_snapshot, code="tool_snapshot_invalid")
            if tool_snapshot is not None else None
        )
        tool_set_hash = tool_snapshot.get("toolSetHash") if tool_snapshot else None
        if tool_set_hash is not None and (
            not isinstance(tool_set_hash, str) or len(tool_set_hash) != 64
        ):
            raise ValueError("tool_snapshot_invalid")
        with self.lock, self._connection() as connection:
            run = connection.execute(
                "SELECT * FROM runs WHERE id = ? AND status = 'running'", (run_id,)
            ).fetchone()
            if run is None:
                raise InvalidRunStateError("run is not active")
            run_snapshot_row = connection.execute(
                """
                SELECT snapshot_json FROM run_resolution_snapshots
                WHERE run_id = ?
                """,
                (run_id,),
            ).fetchone()
            if run_snapshot_row is None:
                raise StorageError("run_resolution_snapshot_invalid")
            run_snapshot = RunResolutionSnapshot.model_validate_json(
                run_snapshot_row["snapshot_json"]
            )
            if rule_resolution_snapshot is None:
                rule_resolution_snapshot = RuleResolutionSnapshot.create(
                    workspace_root=run_snapshot.workspace_identity.path,
                    cwd=run_snapshot.workspace_identity.path,
                    budget_bytes=32 * 1024,
                    used_bytes=0,
                    rules=(),
                    shadowed=(),
                    warnings=(),
                )
                resolution_snapshot = create_step_resolution_snapshot(
                    run_snapshot=run_snapshot,
                    rule_snapshot=rule_resolution_snapshot,
                    tool_snapshot=tool_snapshot,
                    model_context=(),
                    tool_definitions=(),
                    instructions=InstructionResolver().resolve(
                        rule_snapshot=rule_resolution_snapshot,
                        personalization=run_snapshot.personalization.preferences if run_snapshot.personalization is not None else None,
                    ),
                    workspace_version=int(run["workspace_version"]),
                    effective_cwd=rule_resolution_snapshot.cwd,
                    created_at=_now_ms(),
                )
            assert resolution_snapshot is not None
            if (
                resolution_snapshot.run_snapshot_id != run_snapshot.id
                or resolution_snapshot.rule_resolution_snapshot_id
                != rule_resolution_snapshot.id
                or resolution_snapshot.tool_set_hash != tool_set_hash
            ):
                raise ValueError("step_resolution_snapshot_invalid")
            segment = connection.execute(
                """
                SELECT * FROM execution_segments
                WHERE run_id = ? AND status = 'running'
                ORDER BY ordinal DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
            if segment is None:
                segment_id = str(uuid.uuid4())
                ordinal = connection.execute(
                    "SELECT COUNT(*) + 1 FROM execution_segments WHERE run_id = ?",
                    (run_id,),
                ).fetchone()[0]
                now = _now_ms()
                connection.execute(
                    """
                    INSERT INTO execution_segments (
                        id, run_id, ordinal, status, created_at, started_at
                    ) VALUES (?, ?, ?, 'running', ?, ?)
                    """,
                    (segment_id, run_id, ordinal, now, now),
                )
                segment = connection.execute(
                    "SELECT * FROM execution_segments WHERE id = ?", (segment_id,)
                ).fetchone()
            now = _now_ms()
            step_id = str(uuid.uuid4())
            attempt_id = str(uuid.uuid4())
            step_ordinal = segment["step_count"] + 1
            connection.execute(
                """
                INSERT OR IGNORE INTO rule_resolution_snapshots (
                    id, snapshot_hash, snapshot_json, created_at
                ) VALUES (?, ?, ?, ?)
                """,
                (
                    rule_resolution_snapshot.id,
                    rule_resolution_snapshot.snapshot_hash,
                    canonical_json(
                        rule_resolution_snapshot.model_dump(mode="json")
                    ),
                    now,
                ),
            )
            connection.execute(
                """
                INSERT OR IGNORE INTO step_resolution_snapshots (
                    id, run_snapshot_id, rule_snapshot_id, snapshot_hash,
                    snapshot_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    resolution_snapshot.id,
                    resolution_snapshot.run_snapshot_id,
                    resolution_snapshot.rule_resolution_snapshot_id,
                    resolution_snapshot.snapshot_hash,
                    store_step_snapshot(self.database.json_blobs, resolution_snapshot),
                    resolution_snapshot.created_at,
                ),
            )
            connection.execute(
                """
                INSERT INTO steps (
                    id, run_id, segment_id, ordinal, status,
                    observed_reconciliation_epoch, resolution_snapshot_id,
                    tool_snapshot_json,
                    tool_set_hash, created_at
                ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
                """,
                (
                    step_id, run_id, segment["id"], step_ordinal,
                    run["reconciliation_epoch"], resolution_snapshot.id,
                    tool_snapshot_json,
                    tool_set_hash, now,
                ),
            )
            recovered = connection.execute(
                "SELECT a.* FROM model_attempts a JOIN steps s ON s.id=a.step_id WHERE s.run_id=? "
                "ORDER BY a.creation_seq DESC LIMIT 1", (run_id,),
            ).fetchone()
            resume_retry = recovered is not None and json.loads(recovered["retry_decision_json"] or "{}").get("resumeAfterRestart") is True
            connection.execute(
                """
                INSERT INTO model_attempts (
                    id, step_id, ordinal, status, lease_id,
                    configured_provider_id, wire_api, model_id,
                    request_timeout, started_at, request_group_id, retry_index, retry_deadline_at, context_snapshot_id, retry_decision_json
                ) VALUES (?, ?, 1, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    attempt_id,
                    step_id,
                    *_attempt_metadata(connection, run_id),
                    now,
                    recovered["request_group_id"] if resume_retry else attempt_id,
                    recovered["retry_index"] + 1 if resume_retry else 0,
                    recovered["retry_deadline_at"] if resume_retry else None,
                    recovered["context_snapshot_id"] if resume_retry else None,
                    json.dumps({"nextRetryAt": json.loads(recovered["retry_decision_json"]).get("nextRetryAt")}) if resume_retry else None,
                ),
            )
            if resume_retry:
                decision = json.loads(recovered["retry_decision_json"])
                decision.pop("resumeAfterRestart")
                connection.execute("UPDATE model_attempts SET retry_decision_json=? WHERE id=?", (json.dumps(decision), recovered["id"]))
            updated = connection.execute(
                """
                UPDATE runs
                SET model_step_count = model_step_count + 1, updated_at = ?
                WHERE id = ? AND status = 'running'
                """,
                (_now_ms(), run_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("run is not active")
            connection.execute(
                "UPDATE execution_segments SET step_count = step_count + 1 WHERE id = ?",
                (segment["id"],),
            )
            row = connection.execute(
                "SELECT model_step_count FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
        return row["model_step_count"]

    def read_step_tool_snapshot(
        self, run_id: str, model_step_index: int
    ) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT tool_snapshot_json FROM steps
                WHERE run_id = ? ORDER BY creation_seq LIMIT 1 OFFSET ?
                """,
                (run_id, model_step_index - 1),
            ).fetchone()
        if row is None or row["tool_snapshot_json"] is None:
            raise ResourceNotFoundError("tool snapshot not found")
        value = json.loads(row["tool_snapshot_json"])
        if not isinstance(value, dict):
            raise StorageError("tool_snapshot_invalid")
        return value

    def read_rule_resolution_snapshot(
        self, snapshot_id: str
    ) -> RuleResolutionSnapshot:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT snapshot_json FROM rule_resolution_snapshots
                WHERE id = ?
                """,
                (snapshot_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("rule resolution snapshot not found")
        try:
            return RuleResolutionSnapshot.model_validate_json(row["snapshot_json"])
        except (TypeError, ValueError):
            raise StorageError("rule_resolution_snapshot_invalid") from None

    def read_step_resolution_snapshots(
        self, run_id: str
    ) -> tuple[StepResolutionSnapshot, ...]:
        with self.lock:
            rows = self._connection().execute(
                """
                SELECT step_resolution_snapshots.snapshot_json
                FROM steps
                JOIN step_resolution_snapshots
                  ON step_resolution_snapshots.id = steps.resolution_snapshot_id
                WHERE steps.run_id = ? AND step_resolution_snapshots.memory_revoked=0
                ORDER BY steps.creation_seq
                """,
                (run_id,),
            ).fetchall()
        try:
            return tuple(
                read_step_snapshot(self.database.json_blobs, row["snapshot_json"])
                for row in rows
            )
        except (TypeError, ValueError):
            raise StorageError("step_resolution_snapshot_invalid") from None

    def read_current_step_fact(self, run_id: str) -> dict[str, object]:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT steps.id, steps.observed_reconciliation_epoch,
                       model_attempts.id AS model_attempt_id
                FROM steps
                JOIN model_attempts ON model_attempts.step_id = steps.id
                WHERE steps.run_id = ? AND steps.status = 'running'
                  AND model_attempts.status = 'running'
                ORDER BY steps.creation_seq DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
        if row is None:
            raise ResourceNotFoundError("current step not found")
        return {
            "stepId": row["id"],
            "modelAttemptId": row["model_attempt_id"],
            "reconciliationEpoch": row["observed_reconciliation_epoch"],
        }

    def add_effective_time(self, run_id: str, elapsed_ms: int) -> None:
        self.add_effective_time_committed(run_id, elapsed_ms)

    def add_effective_time_committed(
        self, run_id: str, elapsed_ms: int
    ) -> CommittedMutation[dict[str, object]] | None:
        if elapsed_ms <= 0:
            return None
        with self.lock, self._connection() as connection:
            connection.execute(
                "UPDATE runs SET total_effective_ms = total_effective_ms + ? WHERE id = ?",
                (elapsed_ms, run_id),
            )
            connection.execute(
                """
                UPDATE execution_segments
                SET effective_ms = effective_ms + ?
                WHERE id = (
                    SELECT id FROM execution_segments
                    WHERE run_id = ? AND status = 'running'
                    ORDER BY ordinal DESC LIMIT 1
                )
                """,
                (elapsed_ms, run_id),
            )
            run = _run_from_row(connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone())
            event = append_event(
                connection,
                EventType.RUN_UPDATED,
                _now_ms(),
                {"reason": "effective_time"},
                session_id=str(run["sessionId"]),
                run_id=run_id,
            )
        return CommittedMutation(run, (event,))

    def complete_current_step(
        self,
        run_id: str,
        status_value: str,
        *,
        reason: str | None = None,
        progress_signature: ProgressSignature | None = None,
    ) -> None:
        if status_value not in {"completed", "failed", "canceled"}:
            raise ValueError("invalid step status")
        target_status = StepStatus(status_value)
        now = _now_ms()
        with self.lock, self._connection() as connection:
            step = connection.execute(
                """
                SELECT * FROM steps
                WHERE run_id = ? AND status = 'running'
                ORDER BY creation_seq DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
            if step is None:
                return
            ensure_transition(StepStatus.RUNNING, target_status)
            connection.execute(
                """
                UPDATE model_attempts
                SET status = ?, completed_at = ?,
                    error_code = COALESCE(error_code, ?)
                WHERE step_id = ? AND status = 'running'
                """,
                (status_value, now, reason, step["id"]),
            )
            connection.execute(
                """
                UPDATE steps
                SET status = ?, completed_at = ?, progress_signature_json = ?
                WHERE id = ? AND status = 'running'
                """,
                (
                    status_value,
                    now,
                    progress_signature.model_dump_json()
                    if progress_signature is not None else None,
                    step["id"],
                ),
            )
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            append_event(
                connection, EventType.STEP_STATUS_CHANGED, now,
                {
                    "entity_id": step["id"], "previous": "running",
                    "current": status_value, "reason": reason,
                },
                session_id=run["session_id"], run_id=run_id,
            )

    def clear_reconciliation_after_workspace_refresh_committed(
        self, run_id: str, expected_epoch: int, *,
        observed_paths: frozenset[str] | None = None,
    ) -> CommittedMutation[dict[str, object]] | None:
        """Clear a matching reconciliation barrier after verified refresh."""
        if isinstance(expected_epoch, bool) or expected_epoch < 0:
            raise ValueError("invalid reconciliation epoch")
        now = _now_ms()
        with self.lock, self._connection() as connection:
            current = connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            if current is None:
                raise ResourceNotFoundError("run not found")
            if (
                not current["reconciliation_required"]
                or current["reconciliation_epoch"] != expected_epoch
            ):
                return None
            unresolved = connection.execute(
                """
                SELECT tool_calls.tool_name, tool_calls.provenance_json,
                       durable_intents.preconditions_json, durable_intents.status AS intent_status
                FROM durable_intents
                JOIN tool_calls ON tool_calls.id = durable_intents.tool_call_id
                WHERE durable_intents.run_id = ?
                  AND durable_intents.status IN (?, ?, ?)
                  AND NOT (durable_intents.status='running' AND tool_calls.tool_name='run_shell'
                    AND tool_calls.status='completed'
                    AND COALESCE(json_extract(tool_calls.result_json,'$.data.executionStatus'),'')='running'
                    AND COALESCE(json_extract(tool_calls.result_json,'$.reconciliationRequired'),1)=0)
                """,
                (run_id, *_RECONCILIATION_INTENT_STATUSES),
            ).fetchall()
            if any(
                _reconciliation_intent_scope(
                    row["tool_name"], row["provenance_json"], row["preconditions_json"],
                ) != "workspace" for row in unresolved
            ):
                return None
            if observed_paths is not None and (
                not observed_paths or self.reconciliation_file_paths(run_id) != observed_paths
                or any(row["intent_status"] == "running" for row in unresolved)
            ):
                return None
            changed = connection.execute(
                """
                UPDATE runs
                SET reconciliation_required = 0,
                    reconciliation_epoch = reconciliation_epoch + 1,
                    updated_at = ?
                WHERE id = ? AND reconciliation_required = 1
                  AND reconciliation_epoch = ?
                """,
                (now, run_id, expected_epoch),
            )
            if changed.rowcount != 1:
                return None
            connection.execute(
                """
                UPDATE durable_intents
                SET status = 'completed', reconciled_at = ?
                WHERE run_id = ?
                  AND status IN ('uncertain', 'interrupted')
                  AND tool_call_id IN (
                      SELECT id FROM tool_calls
                      WHERE tool_name IN ('apply_patch', 'write_file', 'delete_file')
                  )
                """,
                (now, run_id),
            )
            updated = connection.execute(
                "SELECT * FROM runs WHERE id = ?", (run_id,)
            ).fetchone()
            assert updated is not None
            event = append_event(
                connection,
                EventType.RECONCILIATION_CLEARED,
                now,
                {
                    "epoch": updated["reconciliation_epoch"],
                    "reason": "workspace_target_observation" if observed_paths is not None else "workspace_refresh",
                },
                session_id=current["session_id"],
                run_id=run_id,
            )
        return CommittedMutation(_run_from_row(updated), (event,))

    def reconciliation_file_paths(self, run_id: str) -> frozenset[str] | None:
        """Known uncertain Workspace targets, or None when scope is unknown.

        Healthy running processes are not reconciliation origins. This only
        narrows a barrier; it never clears one or authorizes a file operation.
        """
        with self.lock:
            connection = self._connection()
            run = connection.execute(
                "SELECT reconciliation_required FROM runs WHERE id = ?", (run_id,),
            ).fetchone()
            if run is None:
                raise ResourceNotFoundError("run not found")
            if not run["reconciliation_required"]:
                return frozenset()
            rows = connection.execute(
                """
                SELECT tool_calls.tool_name, tool_calls.provenance_json,
                       durable_intents.preconditions_json
                FROM durable_intents
                JOIN tool_calls ON tool_calls.id = durable_intents.tool_call_id
                WHERE durable_intents.run_id = ?
                  AND durable_intents.status IN ('uncertain', 'interrupted')
                """, (run_id,),
            ).fetchall()
        if not rows:
            return None
        paths: set[str] = set()
        for row in rows:
            if row["tool_name"] not in _WORKSPACE_REFRESH_WORKSPACE_TOOLS:
                return None
            try:
                provenance = json.loads(row["provenance_json"])
                conditions = json.loads(row["preconditions_json"])
            except (TypeError, ValueError):
                return None
            if (
                not isinstance(provenance, dict)
                or provenance.get("kind") != "builtin"
                or provenance.get("sourceId") != "eidos"
                or not isinstance(conditions, dict)
                or conditions.get("mutationScope") not in (None, "workspace")
            ):
                return None
            targets = conditions.get("paths", [conditions.get("path")])
            if not isinstance(targets, list) or not targets:
                return None
            for target in targets:
                if (not isinstance(target, str) or not target or "\x00" in target
                        or Path(target).is_absolute() or ".." in Path(target).parts):
                    return None
                paths.add(target)
        return frozenset(paths)

    def recent_progress_signatures(
        self, run_id: str, limit: int = 8
    ) -> tuple[ProgressSignature, ...]:
        if not 1 <= limit <= 32:
            raise ValueError("invalid signature history limit")
        with self.lock:
            rows = self._connection().execute(
                """
                SELECT progress_signature_json FROM steps
                WHERE run_id = ? AND progress_signature_json IS NOT NULL
                ORDER BY creation_seq DESC LIMIT ?
                """,
                (run_id, limit),
            ).fetchall()
        return tuple(
            ProgressSignature.model_validate_json(row[0]) for row in reversed(rows)
        )

    def complete_current_model_attempt(
        self,
        run_id: str,
        status: str,
        *,
        usage: ModelUsage | None = None,
        provider_name: str | None = None,
        resolved_model_name: str | None = None,
        finish_reason: str | None = None,
        provider_response_id: str | None = None,
        error_code: str | None = None,
        http_status: int | None = None,
        ttft_ms: int | None = None,
        duration_ms: int | None = None,
        had_progress: bool = False,
        response_state: str | None = None,
        phase: str | None = None,
        tool_call_count: int = 0,
        response_replay: ModelResponseReplay | None = None,
        response_text_sha256: str | None = None,
        response_text_bytes: int = 0,
        protocol_diagnostic: ProtocolDiagnostic | None = None,
        retry_decision: dict[str, object] | None = None,
        expected_attempt_id: str | None = None,
        retry_deadline_at: int | None = None,
    ) -> bool:
        if status not in {"completed", "failed", "canceled"}:
            raise ValueError("invalid model attempt status")
        now = _now_ms()
        with self.lock, self._connection() as connection:
            attempt = connection.execute(
                """
                SELECT model_attempts.id FROM model_attempts
                JOIN steps ON steps.id = model_attempts.step_id
                WHERE steps.run_id = ? AND model_attempts.status = 'running'
                ORDER BY model_attempts.creation_seq DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
            if attempt is None or (expected_attempt_id is not None and attempt["id"] != expected_attempt_id):
                return False
            if status != "completed":
                draft = connection.execute("SELECT assistant_item_id FROM model_attempts WHERE id=?", (attempt["id"],)).fetchone()
                if draft[0] is not None:
                    item = connection.execute("SELECT session_id FROM items WHERE id=?", (draft[0],)).fetchone()
                    changed = connection.execute(
                        "UPDATE items SET status='failed',incomplete=1,completed_at=? WHERE id=? AND status='in_progress'", (now, draft[0]),
                    )
                    if changed.rowcount:
                        append_event(connection, EventType.ITEM_COMPLETED, now, {"item_id": draft[0]}, session_id=item[0], run_id=run_id)
            changed = connection.execute(
                """
                UPDATE model_attempts
                SET status = ?, completed_at = ?, provider_name = ?,
                    resolved_model_name = ?, finish_reason = ?,
                    provider_response_id = ?, usage_json = ?, error_code = ?,
                    http_status = ?, ttft_ms = ?, duration_ms = ?, had_progress = ?,
                    response_state = ?, phase = ?, tool_call_count = ?,
                    response_text_sha256 = ?, response_text_bytes = ?,
                    protocol_diagnostics_json = ?, retry_decision_json = ?,
                    response_replay_json = ?, retry_deadline_at = COALESCE(?, retry_deadline_at)
                WHERE id = ? AND status = 'running'
                """,
                (
                    status, now, provider_name, resolved_model_name, finish_reason,
                    provider_response_id,
                    usage.model_dump_json() if usage is not None else None,
                    error_code, http_status, ttft_ms, duration_ms,
                    int(had_progress),
                    response_state,
                    phase,
                    tool_call_count,
                    response_text_sha256,
                    response_text_bytes,
                    (
                        serialize_protocol_diagnostic(protocol_diagnostic)
                        if protocol_diagnostic is not None else None
                    ),
                    (
                        json.dumps(
                            retry_decision,
                            ensure_ascii=False,
                            separators=(",", ":"),
                            sort_keys=True,
                        )
                        if retry_decision is not None else None
                    ),
                    (
                        self.database.json_blobs.put_json("model-response-replay", response_replay.model_dump_json())
                        if response_replay is not None else None
                    ),
                    retry_deadline_at,
                    attempt["id"],
                ),
            )
            if changed.rowcount == 1:
                _append_model_retry_event(
                    connection, attempt["id"], run_id, status, retry_decision, now,
                )
        return changed.rowcount == 1

    def start_retry_model_attempt(
        self, run_id: str, *, context_snapshot_id: str | None = None
    ) -> str:
        """Create the next Attempt immediately before its provider request."""
        now = _now_ms()
        with self.lock, self._connection() as connection:
            step = connection.execute(
                """
                SELECT steps.id FROM steps JOIN runs ON runs.id = steps.run_id
                WHERE steps.run_id = ? AND steps.status = 'running'
                  AND runs.status = 'running'
                ORDER BY steps.creation_seq DESC LIMIT 1
                """,
                (run_id,),
            ).fetchone()
            if step is None:
                raise InvalidRunStateError("model attempt cannot retry")
            running_attempt = connection.execute(
                """
                SELECT id FROM model_attempts
                WHERE step_id = ? AND status = 'running'
                LIMIT 1
                """,
                (step["id"],),
            ).fetchone()
            if running_attempt is not None:
                raise InvalidRunStateError("model attempt cannot retry")
            if context_snapshot_id is not None:
                snapshot = connection.execute(
                    """
                    SELECT id FROM context_snapshots
                    WHERE id = ? AND run_id = ?
                    """,
                    (context_snapshot_id, run_id),
                ).fetchone()
                if snapshot is None:
                    raise InvalidRunStateError("model attempt context snapshot is invalid")
            previous = connection.execute(
                "SELECT * FROM model_attempts WHERE step_id=? ORDER BY ordinal DESC LIMIT 1", (step["id"],),
            ).fetchone()
            last = connection.execute(
                """
                SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM model_attempts
                WHERE step_id = ?
                """,
                (step["id"],),
            ).fetchone()
            attempt_id = str(uuid.uuid4())
            same_request = context_snapshot_id is not None and previous["context_snapshot_id"] == context_snapshot_id
            if context_snapshot_id is not None and not same_request:
                raise InvalidRunStateError("model retry context changed")
            group_id = (previous["request_group_id"] or previous["id"]) if same_request else attempt_id
            retry_index = previous["retry_index"] + 1 if same_request else 0
            deadline = previous["retry_deadline_at"] if same_request else None
            if retry_index >= 6 or (deadline is not None and deadline <= now):
                raise InvalidRunStateError("model retry budget exhausted")
            connection.execute(
                """
                INSERT INTO model_attempts (
                    id, step_id, ordinal, status, context_snapshot_id, lease_id,
                    configured_provider_id, wire_api, model_id,
                    request_timeout, started_at, request_group_id, retry_index, retry_deadline_at
                ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    attempt_id,
                    step["id"],
                    int(last["ordinal"]) + 1,
                    context_snapshot_id,
                    *_attempt_metadata(connection, run_id),
                    now,
                    group_id, retry_index, deadline,
                ),
            )
            if same_request:
                _append_model_retry_event(
                    connection, attempt_id, run_id, "running", None, now,
                    previous_attempt_id=previous["id"],
                )
        return attempt_id

    def read_model_retry_record(self, attempt_id: str) -> ModelRetryRecord:
        with self.lock:
            row = self._connection().execute("SELECT * FROM model_attempts WHERE id=?", (attempt_id,)).fetchone()
        if row is None:
            raise ResourceNotFoundError("model attempt not found")
        decision = json.loads(row["retry_decision_json"] or "{}")
        return ModelRetryRecord(
            attempt_id=row["id"], request_group_id=row["request_group_id"] or row["id"],
            retry_index=row["retry_index"], deadline_at=row["retry_deadline_at"],
            next_retry_at=decision.get("nextRetryAt"),
        )

    def has_recovered_model_retry(self, run_id: str) -> bool:
        with self.lock:
            row = self._connection().execute(
                "SELECT a.retry_decision_json FROM model_attempts a JOIN steps s ON s.id=a.step_id "
                "WHERE s.run_id=? ORDER BY a.creation_seq DESC LIMIT 1", (run_id,),
            ).fetchone()
        return row is not None and json.loads(row[0] or "{}").get("resumeAfterRestart") is True

    def check_model_attempt_active(self, run_id: str, attempt_id: str) -> None:
        with self.lock:
            row = self._connection().execute(
                "SELECT 1 FROM model_attempts a JOIN steps s ON s.id=a.step_id JOIN runs r ON r.id=s.run_id "
                "WHERE a.id=? AND s.run_id=? AND a.status='running' AND s.status='running' "
                "AND r.status='running' AND r.cancel_requested_at IS NULL", (attempt_id, run_id),
            ).fetchone()
        if row is None:
            raise InvalidRunStateError("model attempt is no longer active")

    def read_model_attempts(self, run_id: str) -> list[dict[str, object]]:
        with self.lock:
            rows = self._connection().execute(
                """
                SELECT model_attempts.* FROM model_attempts
                JOIN steps ON steps.id = model_attempts.step_id
                WHERE steps.run_id = ?
                ORDER BY model_attempts.creation_seq
                """,
                (run_id,),
            ).fetchall()
        return [_model_attempt_from_row(row) for row in rows]

    def latest_model_usage(
        self,
        run_id: str,
        *,
        context_snapshot_id: str | None = None,
    ) -> ModelUsage | None:
        """Return the latest provider usage for a Run or exact ContextSnapshot.

        ModelAttempt usage is the durable provider fact. Context Usage callers
        pass a snapshot ID so an older request cannot represent the current
        active context after compaction.
        """
        with self.lock:
            row = self._connection().execute(
                """
                SELECT model_attempts.usage_json
                FROM model_attempts
                JOIN steps ON steps.id = model_attempts.step_id
                WHERE steps.run_id = ?
                  AND model_attempts.usage_json IS NOT NULL
                  AND (
                    ? IS NULL
                    OR model_attempts.context_snapshot_id = ?
                  )
                ORDER BY model_attempts.creation_seq DESC
                LIMIT 1
                """,
                (run_id, context_snapshot_id, context_snapshot_id),
            ).fetchone()
        if row is None:
            return None
        return ModelUsage.model_validate_json(row["usage_json"])

    def create_assistant_item(
        self, run_id: str, model_step_index: int
    ) -> dict[str, object]:
        return self.create_assistant_item_committed(run_id, model_step_index).value

    def create_assistant_item_committed(
        self, run_id: str, model_step_index: int, *, model_attempt_id: str | None = None
    ) -> CommittedMutation[dict[str, object]]:
        return self._create_item_committed(run_id, "assistant_message", model_step_index, model_attempt_id=model_attempt_id)

    def create_finalization_assistant_item_committed(
        self, run_id: str
    ) -> CommittedMutation[dict[str, object]]:
        return self._create_item_committed(run_id, "assistant_message", None)

    def append_item_content(self, item_id: str, delta: str) -> dict[str, object]:
        with self.lock, self._connection() as connection:
            updated = connection.execute(
                """
                UPDATE items SET content = COALESCE(content, '') || ?
                WHERE id = ? AND status = 'in_progress'
                """,
                (delta, item_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("item is not active")
        return self.read_item(item_id)

    def append_item_deltas_committed(
        self,
        item_id: str,
        deltas: tuple[str, ...],
        first_sequence: int,
    ) -> CommittedMutation[dict[str, object]]:
        if not deltas:
            raise ValueError("at least one delta is required")
        with self.lock, self._connection() as connection:
            fact = connection.execute(
                """SELECT session_id, run_id, content FROM items WHERE id = ? AND (
                    status = 'in_progress' OR EXISTS (
                        SELECT 1 FROM tool_calls t WHERE t.item_id = items.id
                        AND t.tool_name = 'run_shell'
                        AND json_extract(t.result_json, '$.data.executionStatus') = 'running'
                    ))""",
                (item_id,),
            ).fetchone()
            if fact is None:
                raise InvalidRunStateError("item is not active")
            updated = connection.execute(
                """
                UPDATE items SET content = COALESCE(content, '') || ?
                WHERE id = ?
                """,
                ("".join(deltas), item_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("item is not active")
            now = _now_ms()
            # UTF-16 units match JavaScript string offsets, including emoji.
            content_offset = len((fact["content"] or "").encode("utf-16-le")) // 2
            delta_events = []
            for index, delta in enumerate(deltas):
                delta_events.append(append_event(
                    connection,
                    EventType.ITEM_DELTA,
                    now,
                    {
                        "item_id": item_id,
                        "sequence": first_sequence + index,
                        "delta": delta,
                        "offset": content_offset,
                    },
                    session_id=fact["session_id"],
                    run_id=fact["run_id"],
                ))
                content_offset += len(delta.encode("utf-16-le")) // 2
            events = tuple(delta_events)
        item = self.read_item(item_id)
        return CommittedMutation(item, events)

    def complete_assistant_item_committed(
        self, item_id: str
    ) -> CommittedMutation[dict[str, object]]:
        return self._complete_item_committed(item_id, "completed")

    def mark_assistant_incomplete_committed(
        self, item_id: str
    ) -> CommittedMutation[dict[str, object]]:
        mutation = self.mark_assistant_incomplete_if_active_committed(item_id)
        if mutation is None:
            raise InvalidRunStateError("assistant item is not active")
        return mutation

    def mark_assistant_incomplete_if_active_committed(
        self, item_id: str
    ) -> CommittedMutation[dict[str, object]] | None:
        with self.lock, self._connection() as connection:
            now = _now_ms()
            fact = connection.execute(
                "SELECT session_id, run_id FROM items WHERE id = ?",
                (item_id,),
            ).fetchone()
            if fact is None:
                raise ResourceNotFoundError("item not found")
            updated = connection.execute(
                """
                UPDATE items
                SET status = 'failed', incomplete = 1, completed_at = ?
                WHERE id = ? AND kind = 'assistant_message'
                  AND status = 'in_progress'
                """,
                (now, item_id),
            )
            if updated.rowcount != 1:
                return None
            event = append_event(
                connection,
                EventType.ITEM_COMPLETED,
                now,
                {"item_id": item_id},
                session_id=fact["session_id"],
                run_id=fact["run_id"],
            )
        return CommittedMutation(self.read_item(item_id), (event,))
    def complete_assistant_and_run(
        self, item_id: str, run_id: str
    ) -> tuple[dict[str, object], dict[str, object]]:
        return self.complete_assistant_and_run_committed(item_id, run_id).value

    def complete_assistant_and_run_committed(
        self, item_id: str, run_id: str, *,
        expected_collaboration: CollaborationState | None = None,
    ) -> CommittedMutation[tuple[dict[str, object], dict[str, object]]]:
        with self.lock, self._connection() as connection:
            if not connection.in_transaction:
                connection.execute("BEGIN IMMEDIATE")
            now = _now_ms()
            run_state = connection.execute(
                "SELECT status, cancel_requested_at, reconciliation_required FROM runs WHERE id = ?",
                (run_id,),
            ).fetchone()
            if run_state is None:
                raise ResourceNotFoundError("run not found")
            if run_state["cancel_requested_at"] is not None:
                raise RunCompletionDeferred("cancel_requested")
            if run_state["status"] != "running":
                raise InvalidRunStateError("run is not active")
            # Input admission and the final status update share this transaction.
            # A message accepted before completion must be sampled before success.
            if connection.execute(
                "SELECT 1 FROM input_mailbox WHERE run_id=? AND status='pending' LIMIT 1",
                (run_id,),
            ).fetchone():
                raise RunCompletionDeferred("pending_input")
            if connection.execute(
                """SELECT 1 FROM agent_delegations d
                JOIN runs r ON r.session_id=d.child_session_id
                WHERE d.parent_run_id=? AND r.status IN (SELECT value FROM json_each(?)) LIMIT 1""",
                (run_id, json.dumps(ACTIVE_STATUSES)),
            ).fetchone():
                raise RunCompletionDeferred("active_children")
            from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
            if BackgroundTaskRepository.has_undelivered_in_connection(connection, run_id):
                # A background command ended after the context of this answer.
                raise RunCompletionDeferred("background_task")
            from eidos_runtime.persistence.teams import TeamRepository
            if TeamRepository.has_undelivered_in_connection(connection, run_id):
                # Messages addressed to this team role arrived after the last context.
                raise RunCompletionDeferred("team_messages")
            if expected_collaboration is not None:
                from eidos_runtime.persistence.collaboration import CollaborationRepository

                if CollaborationRepository.has_unread_in_connection(connection, run_id):
                    raise RunCompletionDeferred("pending_agent_messages")
                current = CollaborationRepository(self.database).state_in_connection(connection, run_id)
                if current != expected_collaboration:
                    raise RunCompletionDeferred("collaboration_changed")
            item_update = connection.execute(
                """
                UPDATE items SET status = 'completed', completed_at = ?
                WHERE id = ? AND run_id = ? AND status = 'in_progress'
                """,
                (now, item_id, run_id),
            )
            if item_update.rowcount != 1:
                raise InvalidRunStateError("assistant item is not active")
            segment_events = transition_segments(
                connection,
                run_id,
                frozenset({SegmentStatus.RUNNING}),
                SegmentStatus.COMPLETED,
                now,
                "run_succeeded",
            )
            item_event = append_event(
                connection,
                EventType.ITEM_COMPLETED,
                now,
                {"item_id": item_id},
                session_id=connection.execute(
                    "SELECT session_id FROM runs WHERE id = ?", (run_id,)
                ).fetchone()["session_id"],
                run_id=run_id,
            )
            run, run_event = transition_run(
                connection,
                run_id,
                frozenset({RunStatus.RUNNING}),
                RunStatus.SUCCEEDED,
                None,
            )
        item = self.read_item(item_id)
        return CommittedMutation(
            (item, run), (*segment_events, item_event, run_event)
        )

    def create_tool_item(
        self,
        run_id: str,
        model_step_index: int,
        batch_order: int,
        provider_call_id: str,
        tool_name: str,
        arguments_json: str,
        *,
        payload_kind: Literal["function", "custom"] = "function",
        provenance: dict[str, object] | None = None,
        tool_set_hash: str | None = None,
    ) -> dict[str, object]:
        return self.create_tool_item_committed(
            run_id,
            model_step_index,
            batch_order,
            provider_call_id,
            tool_name,
            arguments_json,
            payload_kind=payload_kind,
            provenance=provenance,
            tool_set_hash=tool_set_hash,
        ).value

    def create_tool_item_committed(
        self,
        run_id: str,
        model_step_index: int,
        batch_order: int,
        provider_call_id: str,
        tool_name: str,
        arguments_json: str,
        *,
        raw_arguments_json: str | None = None,
        display_intent: str | None = None,
        payload_kind: Literal["function", "custom"] = "function",
        provenance: dict[str, object] | None = None,
        tool_set_hash: str | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        provenance_json = (
            _bounded_canonical_json(provenance, code="tool_provenance_invalid")
            if provenance is not None else None
        )
        if tool_set_hash is not None and len(tool_set_hash) != 64:
            raise ValueError("tool_set_hash_invalid")
        item_id = str(uuid.uuid4())
        tool_call_id = str(uuid.uuid4())
        now = _now_ms()
        item_kind = (
            "file_change"
            if tool_name in {"write_file", "apply_patch", "delete_file"}
            else "command_execution"
            if tool_name == "run_shell"
            else "tool_call"
        )
        with self.lock, self._connection() as connection:
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ? AND status = 'running'",
                (run_id,),
            ).fetchone()
            if run is None:
                raise InvalidRunStateError("run is not active")
            ordinal = self._next_ordinal(connection, run_id)
            connection.execute(
                """
                INSERT INTO items (
                    id, session_id, run_id, ordinal, model_step_index,
                    kind, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'in_progress', ?)
                """,
                (
                    item_id,
                    run["session_id"],
                    run_id,
                    ordinal,
                    model_step_index,
                    item_kind,
                    now,
                ),
            )
            connection.execute(
                """
                INSERT INTO tool_calls (
                    id, item_id, model_step_index, batch_order, provider_call_id,
                    tool_name, payload_kind, status, arguments_json, raw_arguments_json, provenance_json,
                    tool_set_hash, started_at, display_intent
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
                """,
                (
                    tool_call_id,
                    item_id,
                    model_step_index,
                    batch_order,
                    provider_call_id,
                    tool_name,
                    payload_kind,
                    arguments_json,
                    raw_arguments_json,
                    provenance_json,
                    tool_set_hash,
                    now,
                    display_intent,
                ),
            )
            tool_event = append_event(
                connection, EventType.TOOL_CALL_STARTED, now,
                {"tool_call_id": tool_call_id},
                session_id=run["session_id"], run_id=run_id,
            )
            item_event = append_event(
                connection,
                EventType.ITEM_STARTED,
                now,
                {"item_id": item_id},
                session_id=run["session_id"],
                run_id=run_id,
            )
        return CommittedMutation(
            self.read_item(item_id), (tool_event, item_event)
        )

    def complete_tool_item(
        self,
        item_id: str,
        result_json: str,
        *,
        model_result_json: str | None = None,
        ui_result_json: str | None = None,
        progress_fingerprint: str | None = None,
        item_status: str = "completed",
        tool_status: str = "completed",
        workspace_changed: bool = False,
        diff_hash: str | None = None,
    ) -> dict[str, object]:
        return self.complete_tool_item_committed(
            item_id,
            result_json,
            model_result_json=model_result_json,
            ui_result_json=ui_result_json,
            progress_fingerprint=progress_fingerprint,
            item_status=item_status,
            tool_status=tool_status,
            workspace_changed=workspace_changed,
            diff_hash=diff_hash,
        ).value

    def complete_tool_item_committed(
        self,
        item_id: str,
        result_json: str,
        *,
        model_result_json: str | None = None,
        ui_result_json: str | None = None,
        progress_fingerprint: str | None = None,
        item_status: str = "completed",
        tool_status: str = "completed",
        workspace_changed: bool = False,
        diff_hash: str | None = None,
        duration_ms: int | None = None,
        model_content: ToolContentSnapshot | None = None,
        post_hook_event: HookPendingEvent | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        if item_status not in {"completed", "failed", "declined", "canceled"}:
            raise ValueError("invalid item status")
        if tool_status not in {"completed", "failed", "canceled"}:
            raise ValueError("invalid tool status")
        if diff_hash is not None and (
            len(diff_hash) != 64 or any(value not in "0123456789abcdef" for value in diff_hash)
        ):
            raise ValueError("invalid diff hash")
        if duration_ms is not None and duration_ms < 0:
            raise ValueError("invalid tool duration")
        now = _now_ms()
        events: list[dict[str, object]] = []
        with self.lock, self._connection() as connection:
            fact = connection.execute(
                """
                SELECT tool_calls.id AS tool_call_id, tool_calls.tool_name,
                       tool_calls.status AS tool_status,
                       items.run_id, items.session_id
                FROM tool_calls JOIN items ON items.id = tool_calls.item_id
                WHERE items.id = ?
                """,
                (item_id,),
            ).fetchone()
            if fact is None:
                raise InvalidRunStateError("tool item is unavailable")
            if fact["tool_name"] == "update_goal" and json.loads(result_json).get("outcome") == "success":
                from eidos_runtime.domain.goal import GoalDeclaration, GoalError
                from eidos_runtime.persistence.goals import GoalRepository
                from eidos_runtime.runtime.errors import tool_error
                arguments = connection.execute("SELECT arguments_json FROM tool_calls WHERE item_id=?", (item_id,)).fetchone()[0]
                try:
                    GoalRepository(self.database).declare(str(fact["run_id"]), item_id,
                        GoalDeclaration.model_validate_json(arguments), connection=connection)
                except GoalError as error:
                    result_json = json.dumps(tool_error("update_goal", error.code, str(error)))
                    model_result_json = ui_result_json = result_json
                    item_status = tool_status = "failed"
            ensure_transition(
                ToolCallStatus(fact["tool_status"]), ToolCallStatus(tool_status)
            )
            # Revocation may race a tool's return and its durable completion.
            # Never publish a retrieved body after the scope epoch has changed.
            if fact["tool_name"].startswith("memory_"):
                read = connection.execute("SELECT epochs_json,revoked FROM memory_tool_reads WHERE item_id=?", (item_id,)).fetchone()
                if read is not None and (read["revoked"] or not self.database.memory.valid_epochs(connection, json.loads(read["epochs_json"]))):
                    from eidos_runtime.runtime.errors import tool_error
                    result_json = json.dumps(tool_error(fact["tool_name"], "memory_snapshot_revoked", "Historical memory payload revoked."))
                    model_result_json = ui_result_json = result_json
                    connection.execute("UPDATE tool_calls SET arguments_json='{}',raw_arguments_json=NULL WHERE item_id=?", (item_id,))

            if model_content is not None and item_status == "completed" and tool_status == "completed":
                projected = json.loads(model_result_json or result_json)
                if projected.get("outcome") == "success":
                    # The state lock also excludes Blob GC until this reference commits.
                    projected["modelContentSnapshot"] = self.database.json_blobs.put_json(
                        "tool-result-content", model_content.model_dump_json(by_alias=True)
                    )
                    model_result_json = json.dumps(projected, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
                    visible = json.loads(ui_result_json or result_json)
                    attachments = model_content.display_attachments()
                    if attachments and isinstance(visible, dict):
                        # Desktop reads the bytes through the model snapshot reference.
                        visible["attachments"] = attachments
                        ui_result_json = json.dumps(visible, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            tool_update = connection.execute(
                """
                UPDATE tool_calls
                SET status = ?, result_json = ?, model_result_json = ?,
                    ui_result_json = ?, progress_fingerprint = ?,
                    duration_ms = ?, completed_at = ?
                WHERE item_id = ? AND status = 'running'
                """,
                (
                    tool_status,
                    result_json,
                    model_result_json or result_json,
                    ui_result_json or result_json,
                    progress_fingerprint,
                    duration_ms,
                    now,
                    item_id,
                ),
            )
            item_update = connection.execute(
                """
                UPDATE items SET status = ?, completed_at = ?
                WHERE id = ? AND status = 'in_progress'
                """,
                (item_status, now, item_id),
            )
            if tool_update.rowcount != 1 or item_update.rowcount != 1:
                raise InvalidRunStateError("tool item is not active")
            if workspace_changed:
                connection.execute(
                    """
                    UPDATE runs SET workspace_version = workspace_version + 1,
                                    last_diff_hash = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (diff_hash, now, fact["run_id"]),
                )
            try:
                result = json.loads(result_json)
            except json.JSONDecodeError:
                result = {}
            if post_hook_event is not None:
                fields = {**post_hook_event.fields,
                    "tool_response": TypeAdapter(JsonValue).validate_json(result_json)}
                if result.get("code") == "memory_snapshot_revoked":
                    fields["tool_input"] = {}
                HookRepository.record_pending(connection, fact["run_id"], post_hook_event.model_copy(update={"fields": fields}))
            reconciliation_required = _result_reconciliation_required(
                result, tool_name=fact["tool_name"]
            )
            managed_running = (
                fact["tool_name"] == "run_shell"
                and result.get("data", {}).get("executionStatus") == "running"
                and not reconciliation_required
            )
            intent_status = "running" if managed_running else "uncertain" if reconciliation_required else "completed"
            connection.execute(
                """
                UPDATE durable_intents SET status = ?, reconciled_at = ?
                WHERE tool_call_id = ? AND status = 'running'
                """,
                (intent_status, None if managed_running else now, fact["tool_call_id"]),
            )
            events.append(append_event(
                connection, EventType.TOOL_CALL_COMPLETED, now,
                {"tool_call_id": fact["tool_call_id"], "code": result.get("code")},
                session_id=fact["session_id"], run_id=fact["run_id"],
            ))
            events.append(append_event(
                connection,
                EventType.ITEM_COMPLETED,
                now,
                {"item_id": item_id},
                session_id=fact["session_id"],
                run_id=fact["run_id"],
            ))
            events.extend(_background_task_facts(
                connection, fact["tool_name"], str(fact["tool_call_id"]), str(fact["run_id"]),
                str(fact["session_id"]), result, managed_running, now,
            ))
            # An empty poll observes the original Shell intent; it does not
            # create a second uncertainty epoch for that same terminal result.
            observed_shell_origin = False
            if reconciliation_required and fact["tool_name"] == "write_stdin":
                observed_shell_origin = connection.execute(
                    """SELECT 1 FROM tool_calls origin
                       JOIN durable_intents d ON d.tool_call_id = origin.id
                       JOIN tool_calls poll ON poll.id = ?
                       WHERE d.run_id = ? AND d.status = 'uncertain'
                         AND origin.tool_name = 'run_shell'
                         AND COALESCE(json_extract(poll.arguments_json, '$.chars'), '') = ''
                         AND json_extract(origin.result_json, '$.data.executionStatus') = 'exited'
                         AND json_extract(origin.result_json, '$.data.sessionId') = json_extract(poll.arguments_json, '$.sessionId')
                         AND json_extract(origin.result_json, '$.code') = ?
                       LIMIT 1""",
                    (fact["tool_call_id"], fact["run_id"], result.get("code")),
                ).fetchone() is not None
            if reconciliation_required and not observed_shell_origin:
                connection.execute(
                    """
                    UPDATE runs
                    SET reconciliation_required = 1,
                        reconciliation_epoch = reconciliation_epoch + 1,
                        side_effects_may_exist = 1,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (now, fact["run_id"]),
                )
                epoch = connection.execute(
                    "SELECT reconciliation_epoch FROM runs WHERE id = ?",
                    (fact["run_id"],),
                ).fetchone()[0]
                events.append(append_event(
                    connection, EventType.RECONCILIATION_REQUIRED, now,
                    {"epoch": epoch, "reason": str(result.get("code", "outcome_unknown"))},
                    session_id=fact["session_id"], run_id=fact["run_id"],
                ))
        return CommittedMutation(self.read_item(item_id), tuple(events))

    def complete_shell_session_committed(
        self, item_id: str, session_id: str, result_json: str, ui_result_json: str,
        *, workspace_changed: bool = False, diff_hash: str | None = None,
        post_hook_event: HookPendingEvent | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        """Finish the command without rewriting the model's earlier observation."""
        result = json.loads(result_json)
        data = result.get("data", {})
        if data.get("executionStatus") != "exited" or data.get("sessionId") != session_id:
            raise ValueError("invalid shell completion")
        now = _now_ms()
        events: list[dict[str, object]] = []
        with self.lock, self._connection() as connection:
            fact = connection.execute(
                """SELECT t.id, t.result_json, i.run_id, i.session_id
                   FROM tool_calls t JOIN items i ON i.id = t.item_id
                   WHERE i.id = ? AND t.tool_name = 'run_shell'""", (item_id,),
            ).fetchone()
            if fact is None:
                raise InvalidRunStateError("shell item is unavailable")
            previous = json.loads(fact["result_json"] or "{}").get("data", {})
            if previous.get("sessionId") == session_id and previous.get("executionStatus") == "exited":
                return CommittedMutation(self.read_item(item_id), ())
            if previous.get("sessionId") != session_id or previous.get("executionStatus") != "running":
                raise InvalidRunStateError("shell session is not active")
            if post_hook_event is not None:
                HookRepository.record_pending(connection, fact["run_id"], post_hook_event)
            uncertain = _result_reconciliation_required(result, tool_name="run_shell")
            status = "completed" if result.get("outcome") == "success" else "failed"
            connection.execute(
                "UPDATE tool_calls SET result_json = ?, ui_result_json = ?, duration_ms = ? WHERE id = ?",
                (result_json, ui_result_json, result.get("data", {}).get("durationMs"), fact["id"]),
            )
            connection.execute("UPDATE items SET status = ?, completed_at = ? WHERE id = ?", (status, now, item_id))
            connection.execute(
                "UPDATE durable_intents SET status = ?, reconciled_at = ? WHERE tool_call_id = ? AND status = 'running'",
                ("uncertain" if uncertain else "completed", now, fact["id"]),
            )
            connection.execute(
                """UPDATE tool_attempts SET status = ?, result_code = ?, completed_at = ?
                   WHERE tool_call_id = ? AND sandbox_type = 'windows_mxc' AND result_code = 'shell_running'""",
                ("uncertain" if uncertain else status, result.get("code"), now, fact["id"]),
            )
            if workspace_changed:
                connection.execute(
                    "UPDATE runs SET workspace_version = workspace_version + 1, last_diff_hash = ?, updated_at = ? WHERE id = ?",
                    (diff_hash, now, fact["run_id"]),
                )
            if uncertain:
                connection.execute(
                    "UPDATE runs SET reconciliation_required = 1, reconciliation_epoch = reconciliation_epoch + 1, side_effects_may_exist = 1, updated_at = ? WHERE id = ?",
                    (now, fact["run_id"]),
                )
                epoch = connection.execute("SELECT reconciliation_epoch FROM runs WHERE id = ?", (fact["run_id"],)).fetchone()[0]
                events.append(append_event(connection, EventType.RECONCILIATION_REQUIRED, now,
                    {"epoch": epoch, "reason": result.get("code", "outcome_unknown")},
                    session_id=fact["session_id"], run_id=fact["run_id"]))
            events.append(append_event(connection, EventType.ITEM_COMPLETED, now, {"item_id": item_id},
                session_id=fact["session_id"], run_id=fact["run_id"]))
            if connection.execute("SELECT 1 FROM background_tasks WHERE tool_call_id = ?", (fact["id"],)).fetchone():
                from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
                events.append(BackgroundTaskRepository.changed_event(
                    connection, fact["run_id"], fact["session_id"], fact["id"], now))
        return CommittedMutation(self.read_item(item_id), tuple(events))

    def complete_tool_item_once_committed(
        self,
        item_id: str,
        result_json: str,
        *,
        model_result_json: str | None = None,
        ui_result_json: str | None = None,
        progress_fingerprint: str | None = None,
        item_status: str,
        tool_status: str,
        workspace_changed: bool = False,
        diff_hash: str | None = None,
        duration_ms: int | None = None,
        model_content: ToolContentSnapshot | None = None,
        post_hook_event: HookPendingEvent | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock:
            row = self._connection().execute(
                "SELECT status FROM tool_calls WHERE item_id = ?", (item_id,)
            ).fetchone()
            if row is None:
                raise InvalidRunStateError("tool item is unavailable")
            if row["status"] != "running":
                return CommittedMutation(self.read_item(item_id), ())
            return self.complete_tool_item_committed(
                item_id,
                result_json,
                model_result_json=model_result_json,
                ui_result_json=ui_result_json,
                progress_fingerprint=progress_fingerprint,
                item_status=item_status,
                tool_status=tool_status,
                workspace_changed=workspace_changed,
                diff_hash=diff_hash,
                duration_ms=duration_ms,
                model_content=model_content,
                post_hook_event=post_hook_event,
            )

    def begin_approval(
        self,
        item_id: str,
        diff: str,
        base_sha256: str | None,
        *,
        request: dict[str, object] | None = None,
        attempt_ordinal: int = 0,
        approval_kind: str = "tool",
    ) -> dict[str, object]:
        return self.begin_approval_committed(
            item_id,
            diff,
            base_sha256,
            request=request,
            attempt_ordinal=attempt_ordinal,
            approval_kind=approval_kind,
        ).value

    def begin_approval_committed(
        self,
        item_id: str,
        diff: str,
        base_sha256: str | None,
        *,
        request: dict[str, object] | None = None,
        attempt_ordinal: int = 0,
        approval_kind: str = "tool",
    ) -> CommittedMutation[dict[str, object]]:
        if attempt_ordinal not in {0, 1}:
            raise ValueError("invalid approval attempt ordinal")
        if approval_kind not in {
            "tool", "default", "additional_permissions", "escalated"
        }:
            raise ValueError("invalid approval kind")
        request_json = _bounded_canonical_json(
            request or {}, code="approval_request_invalid",
            max_bytes=(MAX_PATCH_ARGUMENT_BYTES if (request or {}).get("kind") == "file_change" else 1024 * 1024),
        )
        now = _now_ms()
        approval_id = str(uuid.uuid4())
        with self.lock, self._connection() as connection:
            row = connection.execute(
                """
                SELECT items.run_id, items.session_id,
                       tool_calls.id AS tool_call_id,
                       tool_calls.arguments_json
                FROM items JOIN tool_calls ON tool_calls.item_id = items.id
                WHERE items.id = ? AND items.status = 'in_progress'
                """,
                (item_id,),
            ).fetchone()
            if row is None:
                raise InvalidRunStateError("tool item is not active")
            tool_update = connection.execute(
                """
                UPDATE tool_calls
                SET approval_status = 'pending', approval_diff = ?, base_sha256 = ?
                WHERE item_id = ? AND status = 'running'
                """,
                (diff, base_sha256, item_id),
            )
            if tool_update.rowcount != 1:
                raise InvalidRunStateError("approval cannot start")
            connection.execute(
                """
                INSERT INTO approvals (
                    id, tool_call_id, run_id, item_id, status,
                    request_hash, request_json, attempt_ordinal,
                    approval_kind, created_at
                ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
                """,
                (
                    approval_id, row["tool_call_id"], row["run_id"], item_id,
                    _canonical_hash({
                        "argumentsJson": row["arguments_json"],
                        "diff": diff,
                        "baseSha256": base_sha256,
                        "requestJson": request_json,
                        "attemptOrdinal": attempt_ordinal,
                        "approvalKind": approval_kind,
                    }),
                    request_json,
                    attempt_ordinal,
                    approval_kind,
                    now,
                ),
            )
            _run, run_event = transition_run(
                connection,
                str(row["run_id"]),
                frozenset({RunStatus.RUNNING}),
                RunStatus.WAITING_APPROVAL,
                "approval_required",
            )
            approval_event = append_event(
                connection, EventType.APPROVAL_STATUS_CHANGED, now,
                {
                    "entity_id": approval_id, "previous": "created",
                    "current": "pending",
                },
                session_id=row["session_id"],
                run_id=row["run_id"],
            )
        return CommittedMutation(
            self.read_item(item_id), (run_event, approval_event)
        )

    def record_tool_attempt(
        self,
        item_id: str,
        *,
        ordinal: int,
        sandbox_type: str,
        sandbox_requested: bool,
        effective_permissions: dict[str, object],
        profile_hash: str | None,
        escalation_reason: str | None,
        status: str,
        result_code: str | None = None,
    ) -> None:
        if ordinal not in {0, 1}:
            raise ValueError("invalid tool attempt ordinal")
        if sandbox_type not in {"macos_seatbelt", "windows_mxc", "none"}:
            raise ValueError("invalid sandbox type")
        if status not in {
            "running", "completed", "failed", "canceled", "uncertain"
        }:
            raise ValueError("invalid tool attempt status")
        permissions_json = _bounded_canonical_json(
            effective_permissions, code="effective_permissions_invalid"
        )
        now = _now_ms()
        with self.lock, self._connection() as connection:
            tool = connection.execute(
                """
                SELECT tool_calls.id FROM tool_calls
                JOIN items ON items.id = tool_calls.item_id
                WHERE items.id = ? AND tool_calls.status = 'running'
                """,
                (item_id,),
            ).fetchone()
            if tool is None:
                raise InvalidRunStateError("tool attempt is not active")
            if status == "running":
                connection.execute(
                    """
                    INSERT INTO tool_attempts (
                        id, tool_call_id, ordinal, sandbox_type,
                        sandbox_requested, effective_permissions_json,
                        profile_hash, escalation_reason, status, started_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
                    """,
                    (
                        str(uuid.uuid4()),
                        tool["id"],
                        ordinal,
                        sandbox_type,
                        int(sandbox_requested),
                        permissions_json,
                        profile_hash,
                        escalation_reason,
                        now,
                    ),
                )
                return
            updated = connection.execute(
                """
                UPDATE tool_attempts
                SET status = ?, completed_at = ?, result_code = ?
                WHERE tool_call_id = ? AND ordinal = ? AND status = 'running'
                """,
                (status, now, result_code, tool["id"], ordinal),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("tool attempt is not running")

    def resolve_approval(
        self,
        item_id: str,
        decision: str,
        feedback: str | None,
        *,
        requeue: bool = False,
    ) -> dict[str, object]:
        return self.resolve_approval_committed(
            item_id, decision, feedback, requeue=requeue
        ).value

    def invalidate_unstarted_approval_committed(
        self, item_id: str, reason: str
    ) -> CommittedMutation[dict[str, object]]:
        """Withdraw a stale prepared action without approving it or ending its Run."""
        with self.lock, self._connection() as connection:
            pending = connection.execute(
                """SELECT a.id,a.run_id,r.session_id FROM approvals a
                   JOIN runs r ON r.id=a.run_id JOIN tool_calls t ON t.item_id=a.item_id
                   WHERE a.item_id=? AND a.status='pending' AND r.status='waiting_approval'
                     AND t.status='running' AND t.approval_status='pending'
                     AND NOT EXISTS(SELECT 1 FROM durable_intents d WHERE d.tool_call_id=t.id)""",
                (item_id,),
            ).fetchone()
            if pending is None:
                return CommittedMutation(self.read_item(item_id), ())
            ensure_transition(ApprovalStatus.PENDING, ApprovalStatus.INVALIDATED)
            stamp = _now_ms()
            connection.execute(
                "UPDATE approvals SET status='invalidated',feedback=?,decided_at=? WHERE id=? AND status='pending'",
                (reason, stamp, pending["id"]),
            )
            connection.execute(
                "UPDATE tool_calls SET approval_status='canceled',approval_feedback=? WHERE item_id=?",
                (reason, item_id),
            )
            _, run_event = transition_run(
                connection, pending["run_id"], frozenset({RunStatus.WAITING_APPROVAL}),
                RunStatus.RUNNING, reason,
            )
            event = append_event(
                connection, EventType.APPROVAL_STATUS_CHANGED, stamp,
                {"entity_id": pending["id"], "previous": "pending", "current": "invalidated", "reason": reason},
                session_id=pending["session_id"], run_id=pending["run_id"],
            )
        return CommittedMutation(self.read_item(item_id), (run_event, event))

    def mark_review_escalated(self, item_id: str, review: dict[str, object]) -> None:
        """Remember that auto review handed this pending approval to the user.

        A restart must not turn the user's question back into a model decision.
        The binding fingerprint in the request is unchanged.
        """
        with self.lock, self._connection() as connection:
            connection.execute(
                """UPDATE approvals SET request_json = json_set(request_json, '$.reviewEscalation', json(?))
                   WHERE item_id = ? AND status = 'pending'""",
                (json.dumps(review, ensure_ascii=False), item_id),
            )

    def resolve_approval_committed(
        self,
        item_id: str,
        decision: str,
        feedback: str | None,
        *,
        requeue: bool = False,
        review: ApprovalReview | None = None,
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            resolution = resolve_approval_and_transition(
                connection,
                item_id=item_id,
                decision=decision,
                feedback=feedback,
                requeue=requeue,
                review=review,
            )
        return CommittedMutation(
            self.read_item(item_id), resolution.events
        )

    def begin_durable_intent(
        self,
        item_id: str,
        *,
        preconditions: dict[str, object],
        approval_required: bool = True,
    ) -> str:
        intent_id = str(uuid.uuid4())
        nonce = str(uuid.uuid4())
        now = _now_ms()
        with self.lock, self._connection() as connection:
            approval_join = (
                "JOIN approvals ON approvals.item_id = items.id"
                if approval_required
                else ""
            )
            approval_condition = (
                "AND approvals.status = 'approved'"
                if approval_required
                else ""
            )
            row = connection.execute(
                f"""
                SELECT items.run_id, items.session_id, tool_calls.id AS tool_call_id,
                       tool_calls.arguments_json
                FROM items JOIN tool_calls ON tool_calls.item_id = items.id
                {approval_join}
                WHERE items.id = ? AND items.status = 'in_progress'
                  AND tool_calls.status = 'running'
                  {approval_condition}
                """,
                (item_id,),
            ).fetchone()
            if row is None:
                raise InvalidRunStateError("authorized intent is unavailable")
            if "webAccessRevision" in preconditions:
                from eidos_runtime.persistence.web_search import WebSearchRepository

                access = WebSearchRepository.read_in(connection).web_access
                if not access.automatic or access.revision != preconditions["webAccessRevision"]:
                    raise InvalidRunStateError("web access changed before authorization")
            connection.execute(
                """
                INSERT INTO durable_intents (
                    id, run_id, tool_call_id, execution_nonce,
                    arguments_hash, preconditions_json, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)
                """,
                (
                    intent_id, row["run_id"], row["tool_call_id"], nonce,
                    hashlib.sha256(row["arguments_json"].encode("utf-8")).hexdigest(),
                    json.dumps(
                        preconditions,
                        ensure_ascii=False,
                        separators=(",", ":"),
                        sort_keys=True,
                    ),
                    now,
                ),
            )
            append_event(
                connection, EventType.TOOL_CALL_STARTED, now,
                {"tool_call_id": row["tool_call_id"]},
                session_id=row["session_id"], run_id=row["run_id"],
            )
        return intent_id

    def side_effect_authorized(self, item_id: str) -> bool:
        with self.lock:
            row = self._connection().execute(
                """
                SELECT 1
                FROM items
                JOIN tool_calls ON tool_calls.item_id = items.id
                JOIN durable_intents
                  ON durable_intents.tool_call_id = tool_calls.id
                WHERE items.id = ?
                  AND items.status = 'in_progress'
                  AND tool_calls.status = 'running'
                  AND durable_intents.status = 'running'
                LIMIT 1
                """,
                (item_id,),
            ).fetchone()
        return row is not None

    def record_shell_display_rewrite(
        self, item_id: str, display_command: str | None,
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            updated = connection.execute(
                """
                UPDATE tool_calls
                SET display_intent = NULL, display_command = ?
                WHERE item_id = ? AND status = 'running' AND tool_name = 'run_shell'
                """,
                (display_command, item_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("shell display is unavailable")
            item = connection.execute(
                "SELECT session_id, run_id FROM items WHERE id = ?", (item_id,),
            ).fetchone()
            event = append_event(
                connection, EventType.ITEM_UPDATED, _now_ms(), {"item_id": item_id},
                session_id=item["session_id"], run_id=item["run_id"],
            )
        return CommittedMutation(self.read_item(item_id), (event,))

    def record_workspace_change(
        self,
        item_id: str,
        *,
        diff: str,
        base_sha256: str | None,
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            updated = connection.execute(
                """
                UPDATE tool_calls
                SET approval_diff = ?, base_sha256 = ?
                WHERE item_id = ? AND status = 'running'
                """,
                (diff, base_sha256, item_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("workspace change is unavailable")
            item = connection.execute("SELECT session_id, run_id FROM items WHERE id = ?", (item_id,)).fetchone()
            event = append_event(connection, EventType.ITEM_UPDATED, _now_ms(), {"item_id": item_id},
                                 session_id=item["session_id"], run_id=item["run_id"])
        return CommittedMutation(self.read_item(item_id), (event,))

    def enqueue_input(self, run_id: str, content: str) -> str:
        if not content or len(content.encode("utf-8")) > 64 * 1024:
            raise ValueError("input is invalid")
        input_id = str(uuid.uuid4())
        now = _now_ms()
        with self.lock, self._connection() as connection:
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ? AND status = 'running'",
                (run_id,),
            ).fetchone()
            if run is None:
                raise InvalidRunStateError("run is not active")
            connection.execute(
                """
                INSERT INTO input_mailbox (id, run_id, content, status, created_at)
                VALUES (?, ?, ?, 'pending', ?)
                """,
                (input_id, run_id, content, now),
            )
            append_event(
                connection, EventType.INPUT_QUEUED, now, {"inputId": input_id},
                session_id=run["session_id"], run_id=run_id,
            )
        return input_id

    def has_pending_input(self, run_id: str) -> bool:
        with self.lock:
            row = self._connection().execute(
                "SELECT 1 FROM input_mailbox WHERE run_id = ? AND status = 'pending' LIMIT 1",
                (run_id,),
            ).fetchone()
        return row is not None

    def consume_pending_inputs(self, run_id: str) -> int:
        return len(self.consume_pending_input_facts(run_id))

    def consume_pending_input_facts(
        self, run_id: str
    ) -> tuple[tuple[str, str], ...]:
        now = _now_ms()
        injected: list[tuple[str, str]] = []
        with self.lock, self._connection() as connection:
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ? AND status = 'running'",
                (run_id,),
            ).fetchone()
            if run is None:
                raise InvalidRunStateError("run is not active")
            pending = connection.execute(
                """
                SELECT * FROM input_mailbox
                WHERE run_id = ? AND status = 'pending' ORDER BY creation_seq
                """,
                (run_id,),
            ).fetchall()
            for entry in pending:
                visible = connection.execute(
                    "SELECT id FROM items WHERE id = ? AND run_id = ? AND kind = 'user_message'",
                    (entry["id"], run_id),
                ).fetchone()
                item_id = entry["id"] if visible is not None else str(uuid.uuid4())
                if visible is not None:
                    # The input was displayed when accepted. Place its model
                    # fact after every result from the preceding sampling step.
                    connection.execute(
                        "UPDATE items SET status = 'completed', completed_at = ?, ordinal = ?, "
                        "creation_seq = (SELECT COALESCE(MAX(creation_seq), 0) + 1 FROM items) WHERE id = ?",
                        (now, self._next_ordinal(connection, run_id), item_id),
                    )
                    append_event(connection, EventType.ITEM_COMPLETED, now, {"itemId": item_id},
                                 session_id=run["session_id"], run_id=run_id)
                else:
                    connection.execute(
                        """
                        INSERT INTO items (
                            id, session_id, run_id, ordinal, kind, status,
                            content, created_at, completed_at
                        ) VALUES (?, ?, ?, ?, 'user_message', 'completed', ?, ?, ?)
                        """,
                        (
                            item_id, run["session_id"], run_id,
                            self._next_ordinal(connection, run_id), entry["content"], now, now,
                        ),
                    )
                updated = connection.execute(
                    """
                    UPDATE input_mailbox SET status = 'injected', injected_at = ?
                    WHERE id = ? AND status = 'pending'
                    """,
                    (now, entry["id"]),
                )
                if updated.rowcount != 1:
                    raise InvalidRunStateError("pending input changed")
                append_event(
                    connection, EventType.INPUT_INJECTED, now,
                    {"inputId": entry["id"]},
                    session_id=run["session_id"], run_id=run_id,
                )
                injected.append((item_id, str(entry["content"])))
        return tuple(injected)

    def _create_item_committed(
        self, run_id: str, kind: str, model_step_index: int | None, *, model_attempt_id: str | None = None
    ) -> CommittedMutation[dict[str, object]]:
        item_id = str(uuid.uuid4())
        now = _now_ms()
        with self.lock, self._connection() as connection:
            if model_attempt_id is not None:
                self.check_model_attempt_active(run_id, model_attempt_id)
            run = connection.execute(
                "SELECT session_id FROM runs WHERE id = ? AND status IN ('running', 'finalizing')",
                (run_id,),
            ).fetchone()
            if run is None:
                raise InvalidRunStateError("run is not active")
            ordinal = self._next_ordinal(connection, run_id)
            connection.execute(
                """
                INSERT INTO items (
                    id, session_id, run_id, ordinal, model_step_index,
                    kind, status, content, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'in_progress', '', ?)
                """,
                (
                    item_id,
                    run["session_id"],
                    run_id,
                    ordinal,
                    model_step_index,
                    kind,
                    now,
                ),
            )
            event = append_event(
                connection,
                EventType.ITEM_STARTED,
                now,
                {"item_id": item_id},
                session_id=run["session_id"],
                run_id=run_id,
            )
            if model_attempt_id is not None:
                changed = connection.execute(
                    "UPDATE model_attempts SET assistant_item_id=? WHERE id=? AND assistant_item_id IS NULL",
                    (item_id, model_attempt_id),
                )
                if changed.rowcount != 1:
                    raise InvalidRunStateError("model attempt already owns an assistant item")
        return CommittedMutation(self.read_item(item_id), (event,))

    def _complete_item_committed(
        self, item_id: str, status_value: str
    ) -> CommittedMutation[dict[str, object]]:
        with self.lock, self._connection() as connection:
            fact = connection.execute(
                "SELECT session_id, run_id FROM items WHERE id = ?",
                (item_id,),
            ).fetchone()
            if fact is None:
                raise ResourceNotFoundError("item not found")
            now = _now_ms()
            updated = connection.execute(
                """
                UPDATE items SET status = ?, completed_at = ?
                WHERE id = ? AND status = 'in_progress'
                """,
                (status_value, now, item_id),
            )
            if updated.rowcount != 1:
                raise InvalidRunStateError("item is not active")
            event = append_event(
                connection,
                EventType.ITEM_COMPLETED,
                now,
                {"item_id": item_id},
                session_id=fact["session_id"],
                run_id=fact["run_id"],
            )
        return CommittedMutation(self.read_item(item_id), (event,))


def _background_task_facts(
    connection: sqlite3.Connection, tool_name: str, tool_call_id: str, run_id: str,
    session_id: str, result: dict[str, object], managed_running: bool, now: int,
) -> list[dict[str, object]]:
    """Background facts committed with the ToolCall result that produced them."""
    from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository

    data = result.get("data")
    if not isinstance(data, dict):
        return []
    events: list[dict[str, object] | None] = []
    origin = data.get("background")
    if tool_name == "run_shell":
        # The user can move a run_shell command before it returns (promoted).
        if managed_running and origin in {"auto", "explicit", "promoted"}:
            events.append(BackgroundTaskRepository.record_in_connection(
                connection, run_id, session_id, tool_call_id, origin, now))
        return [event for event in events if event is not None]
    shell_session_id = data.get("sessionId")
    if tool_name not in {"write_stdin", "control_shell"} or not isinstance(shell_session_id, str):
        return []
    origin_call = BackgroundTaskRepository.shell_tool_call(connection, run_id, shell_session_id)
    if origin_call is None:
        return []
    if origin == "promoted" and data.get("executionStatus") == "running":
        events.append(BackgroundTaskRepository.record_in_connection(
            connection, run_id, session_id, origin_call, "promoted", now))
    # The command may still be stopping when control_shell returns.
    if data.get("controlAction") == "terminate" and data.get("termination") in {"terminated", "running"}:
        events.append(BackgroundTaskRepository.stopped_in_connection(
            connection, run_id, session_id, origin_call, "model", now))
    if data.get("executionStatus") == "exited" or data.get("backgroundProcesses") is True:
        events.append(BackgroundTaskRepository.observe_poll_in_connection(
            connection, run_id, session_id, shell_session_id, now))
    return [event for event in events if event is not None]
