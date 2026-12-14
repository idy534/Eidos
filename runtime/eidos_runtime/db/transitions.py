from __future__ import annotations

from eidos_runtime.domain.approval_policy import ApprovalReview
from eidos_runtime.domain.run_termination import RunTermination

from dataclasses import dataclass
import json
import sqlite3

from eidos_runtime.db.database import now_ms as _now_ms
from eidos_runtime.db.errors import InvalidRunStateError, ResourceNotFoundError
from eidos_runtime.db.events import append_event
from eidos_runtime.db.mappers import _run_from_row
from eidos_runtime.runtime.state_machine import (
    ApprovalStatus,
    EventType,
    RunStatus,
    SegmentStatus,
    StepStatus,
    ToolCallStatus,
    ensure_transition,
)


@dataclass(frozen=True)
class ApprovalResolution:
    run: dict[str, object]
    approval_id: str
    approval_status: ApprovalStatus
    events: tuple[dict[str, object], ...]


def transition_run(
    connection: sqlite3.Connection,
    run_id: str,
    expected_statuses: frozenset[RunStatus],
    target_status: RunStatus,
    reason: str | None,
    *,
    termination: RunTermination | None = None,
) -> tuple[dict[str, object], dict[str, object]]:
    """Validate, update, and event one persisted Run transition."""
    row = connection.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
    if row is None:
        raise ResourceNotFoundError("run not found")
    current = RunStatus(row["status"])
    if current not in expected_statuses:
        raise InvalidRunStateError("run status changed")
    ensure_transition(current, target_status)
    now = _now_ms()
    updates: dict[str, object] = {"status": target_status.value, "updated_at": now}
    if target_status is RunStatus.RUNNING:
        updates.update({"started_at": row["started_at"] or now, "enqueued_at": None})
    elif target_status is RunStatus.QUEUED:
        updates["enqueued_at"] = now
    elif target_status is RunStatus.FAILED:
        updates.update({"error_code": reason, "completed_at": now})
    elif target_status is RunStatus.STOPPED:
        updates.update({"stop_reason": reason, "completed_at": now})
    elif target_status is RunStatus.FINALIZING:
        updates["stop_reason"] = reason
    elif target_status is RunStatus.CANCELED:
        updates.update({
            "completed_at": now,
            "cancel_completed_at": now,
            "cancel_failure_code": None,
        })
    elif target_status is RunStatus.INTERRUPTED:
        updates.update({"error_code": "RUNTIME_INTERRUPTED", "stop_reason": reason, "completed_at": now})
        if row["cancel_requested_at"] is not None:
            updates.update({"cancel_completed_at": now, "cancel_failure_code": None})
    elif target_status is RunStatus.SUCCEEDED:
        updates["completed_at"] = now
    if target_status in {RunStatus.FAILED, RunStatus.STOPPED, RunStatus.INTERRUPTED}:
        termination = termination or RunTermination(
            stage="runtime" if target_status is RunStatus.FAILED else "lifecycle",
            reason=reason or "unknown",
        )
        updates["termination_json"] = termination.model_dump_json(exclude_none=True)
    assignments = ", ".join(f"{column} = ?" for column in updates)
    changed = connection.execute(
        f"UPDATE runs SET {assignments} WHERE id = ? AND status = ?",
        (*updates.values(), run_id, current.value),
    )
    if changed.rowcount != 1:
        raise InvalidRunStateError("run status changed")
    connection.execute(
        "UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?",
        (now, str(row["session_id"])),
    )
    run = _run_from_row(
        connection.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
    )
    event = append_event(
        connection,
        EventType.RUN_STATUS_CHANGED,
        now,
        {
            "previous": current, "current": target_status, "reason": reason,
            **({"termination": termination.to_wire_dict(exclude_none=True)} if termination else {}),
        },
        session_id=str(run["sessionId"]),
        run_id=run_id,
    )
    from eidos_runtime.persistence.personal import work_transition
    work_transition(connection, str(run["sessionId"]), run_id, target_status.value, now)
    if target_status in {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.STOPPED, RunStatus.CANCELED, RunStatus.INTERRUPTED}:
        from eidos_runtime.persistence.goals import settle_goal_run
        settle_goal_run(connection, run_id, target_status.value, reason)
        from eidos_runtime.persistence.automations import settle_automation_run
        settle_automation_run(connection, run_id, target_status.value)
        from eidos_runtime.persistence.teams import TeamRepository
        TeamRepository.settle_run_in_connection(connection, run_id, target_status.value)
        connection.execute("UPDATE agent_waits SET status='canceled' WHERE run_id=? AND status='pending'", (run_id,))
        owner = connection.execute('SELECT p.id,p.session_id FROM agent_delegations d JOIN runs p ON p.id=d.parent_run_id WHERE d.child_session_id=?', (run['sessionId'],)).fetchone()
        if owner is not None:
            append_event(connection, EventType.RUN_UPDATED, now, {'reason': 'agent_result_available'}, session_id=owner['session_id'], run_id=owner['id'])
    elif target_status is RunStatus.RUNNING:
        from eidos_runtime.persistence.goals import attach_goal_run
        attach_goal_run(connection, run_id)
    origin = connection.execute("SELECT goal_id,trigger,sequence FROM goal_runs WHERE run_id=?", (run_id,)).fetchone()
    if origin is not None:
        from eidos_runtime.domain.goal import GoalRunOrigin
        run["goalOrigin"] = GoalRunOrigin(goal_id=origin["goal_id"], trigger=origin["trigger"], sequence=origin["sequence"]).to_wire_dict()
    return run, event

def transition_segments(
    connection: sqlite3.Connection,
    run_id: str,
    expected_statuses: frozenset[SegmentStatus],
    target_status: SegmentStatus,
    now: int,
    reason: str,
) -> tuple[dict[str, object], ...]:
    run = connection.execute(
        "SELECT session_id FROM runs WHERE id = ?", (run_id,)
    ).fetchone()
    if run is None:
        raise ResourceNotFoundError("run not found")
    placeholders = ",".join("?" for _ in expected_statuses)
    rows = connection.execute(
        f"""
        SELECT id, status FROM execution_segments
        WHERE run_id = ? AND status IN ({placeholders})
        """,
        (run_id, *(status.value for status in expected_statuses)),
    ).fetchall()
    events: list[dict[str, object]] = []
    for row in rows:
        current = SegmentStatus(row["status"])
        ensure_transition(current, target_status)
        completed_at = (
            now
            if target_status in {
                SegmentStatus.COMPLETED,
                SegmentStatus.FAILED,
                SegmentStatus.CANCELED,
            }
            else None
        )
        connection.execute(
            """
            UPDATE execution_segments
            SET status = ?, completed_at = ?,
                started_at = CASE
                    WHEN ? = 'running' THEN COALESCE(started_at, ?)
                    ELSE started_at
                END
            WHERE id = ? AND status = ?
            """,
            (
                target_status.value,
                completed_at,
                target_status.value,
                now,
                row["id"],
                current.value,
            ),
        )
        events.append(append_event(
            connection,
            EventType.SEGMENT_STATUS_CHANGED,
            now,
            {
                "entity_id": row["id"],
                "previous": current.value,
                "current": target_status.value,
                "reason": reason,
            },
            session_id=run["session_id"],
            run_id=run_id,
        ))
    return tuple(events)


def resolve_approval_and_transition(
    connection: sqlite3.Connection,
    *,
    item_id: str,
    decision: str,
    feedback: str | None,
    requeue: bool,
    review: ApprovalReview | None = None,
) -> ApprovalResolution:
    if decision not in {"approve", "reject"}:
        raise ValueError("invalid approval decision")
    fact = connection.execute(
        """
        SELECT items.run_id, runs.consecutive_rejects, runs.approval_mode,
               approvals.id AS approval_id, approvals.request_json
        FROM items
        JOIN runs ON runs.id = items.run_id
        JOIN approvals ON approvals.item_id = items.id
        WHERE items.id = ? AND items.status = 'in_progress'
          AND runs.status = 'waiting_approval'
          AND approvals.status = 'pending'
        """,
        (item_id,),
    ).fetchone()
    if fact is None:
        raise InvalidRunStateError("approval is no longer pending")
    expected_source = {"manual": None, "auto_review": "model", "full_access": "mode"}[fact["approval_mode"]]
    human_confirmation = json.loads(fact["request_json"]).get("requiresHumanConfirmation") is True
    if fact["approval_mode"] == "auto_review" and human_confirmation:
        # Reserved requests need the user to approve. The reviewer may only
        # decline one the user did not ask for.
        expected_source = (
            "model" if review is not None and review.source == "model" and decision == "reject"
            else "manual"
        )
    if fact["approval_mode"] == "auto_review" and review is not None and review.source == "manual" and review.allows_manual_fallback:
        expected_source = "manual"
    if review is not None and review.source == "hook" and not human_confirmation and fact["approval_mode"] != "full_access":
        from eidos_runtime.domain.hooks import HookResult
        fingerprint = json.loads(fact["request_json"]).get("permissionBlockFingerprint")
        results = tuple(HookResult.model_validate_json(row["result_json"]) for row in connection.execute(
            "SELECT result_json FROM hook_invocations WHERE run_id=? AND event='PermissionRequest' AND event_key=? AND background=0 AND result_json IS NOT NULL",
            (fact["run_id"], "permission:" + item_id + ":" + str(fingerprint)),
        ))
        if (decision == "approve" and review.reason_code == "hook_permission_allowed"
                and any(result.status == "completed" and result.permission_decision == "allow" for result in results)
                and not any(result.permission_decision == "deny" or result.action == "deny" for result in results)):
            expected_source = "hook"
    if (review.source if review is not None else None) != expected_source:
        raise InvalidRunStateError("approval source does not match run policy")
    if review is not None and review.decision != decision:
        raise InvalidRunStateError("approval decision does not match review")

    now = _now_ms()
    target_approval = (
        ApprovalStatus.APPROVED
        if decision == "approve"
        else ApprovalStatus.REJECTED
    )
    ensure_transition(ApprovalStatus.PENDING, target_approval)
    tool_update = connection.execute(
        """
        UPDATE tool_calls
        SET approval_status = 'resolved', approval_decision = ?,
            approval_feedback = ?
        WHERE item_id = ? AND status = 'running'
          AND approval_status = 'pending'
        """,
        (decision, feedback, item_id),
    )
    approval_update = connection.execute(
        """
        UPDATE approvals
        SET status = ?, decision = ?, feedback = ?, decided_at = ?, review_json = ?
        WHERE id = ? AND status = 'pending'
        """,
        (
            target_approval.value,
            decision,
            feedback,
            now,
            review.model_dump_json() if review is not None else None,
            fact["approval_id"],
        ),
    )
    rejects = int(fact["consecutive_rejects"]) + (
        1 if decision == "reject" else 0
    )
    reject_update = connection.execute(
        """
        UPDATE runs SET consecutive_rejects = ?
        WHERE id = ? AND status = 'waiting_approval'
        """,
        (rejects, fact["run_id"]),
    )
    if (
        tool_update.rowcount != 1
        or approval_update.rowcount != 1
        or reject_update.rowcount != 1
    ):
        raise InvalidRunStateError("approval is no longer pending")

    target_run = RunStatus.QUEUED if requeue else RunStatus.RUNNING
    reason = "approval_resolved"
    events: list[dict[str, object]] = []
    if target_run is RunStatus.QUEUED:
        events.extend(transition_segments(
            connection,
            str(fact["run_id"]),
            frozenset({SegmentStatus.RUNNING}),
            SegmentStatus.QUEUED,
            now,
            reason,
        ))
    run, run_event = transition_run(
        connection,
        str(fact["run_id"]),
        frozenset({RunStatus.WAITING_APPROVAL}),
        target_run,
        reason,
    )
    approval_event = append_event(
        connection,
        EventType.APPROVAL_STATUS_CHANGED,
        now,
        {
            "entity_id": fact["approval_id"],
            "previous": ApprovalStatus.PENDING.value,
            "current": target_approval.value,
        },
        session_id=str(run["sessionId"]),
        run_id=str(fact["run_id"]),
    )
    return ApprovalResolution(
        run=run,
        approval_id=str(fact["approval_id"]),
        approval_status=target_approval,
        events=(*events, run_event, approval_event),
    )

def settle_run_children(
    connection: sqlite3.Connection,
    run_id: str,
    target_status: RunStatus,
    now: int,
) -> tuple[dict[str, object], ...]:
    """Settle active child facts in the same transaction as a terminal Run."""
    run = connection.execute(
        "SELECT session_id FROM runs WHERE id = ?", (run_id,)
    ).fetchone()
    if run is None:
        raise ResourceNotFoundError("run not found")
    connection.execute("UPDATE user_input_requests SET status='canceled' WHERE run_id=? AND status='pending'", (run_id,))
    events: list[dict[str, object]] = []
    tool_rows = connection.execute(
        """
        SELECT tool_calls.id FROM tool_calls
        JOIN items ON items.id = tool_calls.item_id
        WHERE items.run_id = ? AND tool_calls.status = 'running'
        """,
        (run_id,),
    ).fetchall()
    for tool in tool_rows:
        ensure_transition(ToolCallStatus.RUNNING, ToolCallStatus.CANCELED)
        connection.execute(
            """
            UPDATE tool_calls SET status = 'canceled', completed_at = ?
            WHERE id = ? AND status = 'running'
            """,
            (now, tool["id"]),
        )
        events.append(append_event(
            connection,
            EventType.TOOL_CALL_COMPLETED,
            now,
            {"tool_call_id": tool["id"], "code": "run_terminated"},
            session_id=run["session_id"],
            run_id=run_id,
        ))

    approval_target = (
        ApprovalStatus.CANCELED
        if target_status is RunStatus.CANCELED
        else ApprovalStatus.INVALIDATED
    )
    approvals = connection.execute(
        "SELECT id FROM approvals WHERE run_id = ? AND status = 'pending'",
        (run_id,),
    ).fetchall()
    for approval in approvals:
        ensure_transition(ApprovalStatus.PENDING, approval_target)
        connection.execute(
            "UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
            (approval_target.value, now, approval["id"]),
        )
        events.append(append_event(
            connection,
            EventType.APPROVAL_STATUS_CHANGED,
            now,
            {
                "entity_id": approval["id"],
                "previous": ApprovalStatus.PENDING.value,
                "current": approval_target.value,
            },
            session_id=run["session_id"],
            run_id=run_id,
        ))
    connection.execute(
        """
        UPDATE tool_calls SET approval_status = 'canceled'
        WHERE approval_status = 'pending'
          AND item_id IN (SELECT id FROM items WHERE run_id = ?)
        """,
        (run_id,),
    )

    finalization_target = (
        "canceled" if target_status is RunStatus.CANCELED else "interrupted"
    )
    attempts = connection.execute(
        """
        SELECT id FROM finalization_attempts
        WHERE run_id = ? AND status = 'running'
        """,
        (run_id,),
    ).fetchall()
    for attempt in attempts:
        error_code = (
            "finalization_canceled"
            if finalization_target == "canceled"
            else "finalization_interrupted"
        )
        connection.execute(
            """
            UPDATE finalization_attempts
            SET status = ?, completed_at = ?, error_code = ?, updated_at = ?
            WHERE id = ? AND status = 'running'
            """,
            (
                finalization_target,
                now,
                error_code,
                now,
                attempt["id"],
            ),
        )
        events.append(append_event(
            connection,
            EventType.FINALIZATION_STATUS_CHANGED,
            now,
            {
                "entity_id": attempt["id"],
                "previous": "running",
                "current": finalization_target,
                "reason": error_code,
            },
            session_id=run["session_id"],
            run_id=run_id,
        ))

    item_rows = connection.execute(
        "SELECT id FROM items WHERE run_id = ? AND status = 'in_progress'",
        (run_id,),
    ).fetchall()
    for item in item_rows:
        connection.execute(
            """
            UPDATE items SET status = 'canceled', completed_at = ?
            WHERE id = ? AND status = 'in_progress'
            """,
            (now, item["id"]),
        )
        events.append(append_event(
            connection,
            EventType.ITEM_COMPLETED,
            now,
            {"item_id": item["id"]},
            session_id=run["session_id"],
            run_id=run_id,
        ))

    step_target = (
        StepStatus.CANCELED
        if target_status is RunStatus.CANCELED
        else StepStatus.FAILED
    )
    steps = connection.execute(
        "SELECT id FROM steps WHERE run_id = ? AND status = 'running'",
        (run_id,),
    ).fetchall()
    for step in steps:
        ensure_transition(StepStatus.RUNNING, step_target)
        connection.execute(
            """
            UPDATE model_attempts
            SET status = ?, completed_at = ?,
                error_code = COALESCE(error_code, 'run_terminated')
            WHERE step_id = ? AND status = 'running'
            """,
            (step_target.value, now, step["id"]),
        )
        connection.execute(
            "UPDATE steps SET status = ?, completed_at = ? WHERE id = ? AND status = 'running'",
            (step_target.value, now, step["id"]),
        )
        events.append(append_event(
            connection,
            EventType.STEP_STATUS_CHANGED,
            now,
            {
                "entity_id": step["id"],
                "previous": StepStatus.RUNNING.value,
                "current": step_target.value,
                "reason": "run_terminated",
            },
            session_id=run["session_id"],
            run_id=run_id,
        ))

    segment_target = (
        SegmentStatus.CANCELED
        if target_status is RunStatus.CANCELED
        else SegmentStatus.FAILED
    )
    events.extend(transition_segments(
        connection,
        run_id,
        frozenset({SegmentStatus.QUEUED, SegmentStatus.RUNNING}),
        segment_target,
        now,
        "run_terminated",
    ))
    connection.execute(
        "UPDATE input_mailbox SET status = 'canceled' WHERE run_id = ? AND status = 'pending'",
        (run_id,),
    )
    return tuple(events)


def requeue_run_children(
    connection: sqlite3.Connection,
    run_id: str,
    now: int,
    reason: str,
) -> tuple[dict[str, object], ...]:
    """Close only interrupted model facts before a Run returns to the queue."""
    run = connection.execute(
        "SELECT session_id FROM runs WHERE id = ?", (run_id,)
    ).fetchone()
    if run is None:
        raise ResourceNotFoundError("run not found")
    events: list[dict[str, object]] = []
    assistant_items = connection.execute(
        """
        SELECT id FROM items
        WHERE run_id = ? AND kind = 'assistant_message' AND status = 'in_progress'
        """,
        (run_id,),
    ).fetchall()
    for item in assistant_items:
        connection.execute(
            """
            UPDATE items
            SET status = 'failed', incomplete = 1, completed_at = ?
            WHERE id = ? AND status = 'in_progress'
            """,
            (now, item["id"]),
        )
        events.append(append_event(
            connection,
            EventType.ITEM_COMPLETED,
            now,
            {"item_id": item["id"]},
            session_id=run["session_id"],
            run_id=run_id,
        ))

    model_attempts = connection.execute(
        """
        SELECT model_attempts.id
        FROM model_attempts
        JOIN steps ON steps.id = model_attempts.step_id
        WHERE steps.run_id = ? AND model_attempts.status = 'running'
        """,
        (run_id,),
    ).fetchall()
    for attempt in model_attempts:
        connection.execute(
            """
            UPDATE model_attempts
            SET status = 'failed', completed_at = ?,
                error_code = COALESCE(error_code, 'runtime_interrupted')
            WHERE id = ? AND status = 'running'
            """,
            (now, attempt["id"]),
        )

    steps = connection.execute(
        "SELECT id FROM steps WHERE run_id = ? AND status = 'running'",
        (run_id,),
    ).fetchall()
    for step in steps:
        ensure_transition(StepStatus.RUNNING, StepStatus.FAILED)
        connection.execute(
            """
            UPDATE steps
            SET status = 'failed', completed_at = ?
            WHERE id = ? AND status = 'running'
            """,
            (now, step["id"]),
        )
        events.append(append_event(
            connection,
            EventType.STEP_STATUS_CHANGED,
            now,
            {
                "entity_id": step["id"],
                "previous": StepStatus.RUNNING.value,
                "current": StepStatus.FAILED.value,
                "reason": reason,
            },
            session_id=run["session_id"],
            run_id=run_id,
        ))

    events.extend(transition_segments(
        connection,
        run_id,
        frozenset({SegmentStatus.RUNNING}),
        SegmentStatus.QUEUED,
        now,
        reason,
    ))
    return tuple(events)
