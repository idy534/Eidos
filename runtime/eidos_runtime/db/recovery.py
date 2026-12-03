from __future__ import annotations

import sqlite3
import json

from eidos_runtime.db.database import now_ms as _now_ms
from eidos_runtime.db.events import append_event
from eidos_runtime.db.transitions import (
    requeue_run_children,
    settle_run_children,
    transition_run,
)
from eidos_runtime.db.invariants import verify_runtime_invariants
from eidos_runtime.model.client import ModelProfileSnapshot
from eidos_runtime.runtime.state_machine import (
    ApprovalStatus,
    EventType,
    RunStatus,
    ensure_transition,
)


def _recover_completed_shell_cleanup(connection: sqlite3.Connection, now: int) -> None:
    """Correct the old cleanup-only interruption without replaying any work."""
    while rows := connection.execute("""
        SELECT r.id, r.session_id FROM runs r
        WHERE r.status = 'interrupted' AND r.stop_reason = 'active_shell_stopped'
          AND r.error_code = 'RUNTIME_INTERRUPTED'
          AND r.cancel_requested_at IS NULL AND r.completed_at IS NOT NULL
          AND (r.termination_json IS NULL OR (
              json_extract(r.termination_json, '$.stage') = 'lifecycle'
              AND json_extract(r.termination_json, '$.reason') = 'active_shell_stopped'))
          AND EXISTS (
              SELECT 1 FROM items i WHERE i.run_id = r.id
                AND i.ordinal = (SELECT MAX(last.ordinal) FROM items last WHERE last.run_id = r.id)
                AND i.kind = 'assistant_message' AND i.status = 'completed'
                AND i.incomplete = 0 AND length(trim(i.content)) > 0)
          AND NOT EXISTS (SELECT 1 FROM items i WHERE i.run_id = r.id AND i.status = 'in_progress')
          AND NOT EXISTS (SELECT 1 FROM input_mailbox m WHERE m.run_id = r.id AND m.status = 'pending')
          AND NOT EXISTS (
              SELECT 1 FROM agent_delegations d JOIN runs child ON child.session_id = d.child_session_id
              WHERE d.parent_run_id = r.id
                AND child.status IN ('queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'))
        ORDER BY r.creation_seq LIMIT 100
    """).fetchall():
        for row in rows:
            # Only segments explicitly failed by this old completion path change.
            segments = connection.execute("""
                SELECT s.id FROM execution_segments s
                WHERE s.run_id = ? AND s.status = 'failed' AND EXISTS (
                    SELECT 1 FROM events e WHERE e.run_id = s.run_id
                      AND e.event_type = 'segment.status_changed'
                      AND json_extract(e.payload_json, '$.entity_id') = s.id
                      AND json_extract(e.payload_json, '$.current') = 'failed'
                      AND json_extract(e.payload_json, '$.reason') = 'active_shell_stopped')
            """, (row["id"],)).fetchall()
            for segment in segments:
                connection.execute(
                    "UPDATE execution_segments SET status = 'completed' WHERE id = ?",
                    (segment["id"],),
                )
                append_event(connection, EventType.SEGMENT_STATUS_CHANGED, now, {
                    "entity_id": segment["id"], "previous": "failed", "current": "completed",
                    "reason": "shell_cleanup_completion_recovered",
                }, session_id=row["session_id"], run_id=row["id"])
            connection.execute("""
                UPDATE runs SET status = 'succeeded', error_code = NULL,
                    stop_reason = NULL, termination_json = NULL WHERE id = ?
            """, (row["id"],))
            append_event(connection, EventType.RUN_STATUS_CHANGED, now, {
                "previous": RunStatus.INTERRUPTED, "current": RunStatus.SUCCEEDED,
                "reason": "shell_cleanup_completion_recovered",
            }, session_id=row["session_id"], run_id=row["id"])


def recover_runtime_facts(connection: sqlite3.Connection) -> None:
    """Recover abandoned persisted facts without consulting in-memory phases."""
    now = _now_ms()
    # Recovery runs after both stages of legacy schema migration have finished.
    # An abandoned Hook may already have changed files or external state.
    hook_runs = connection.execute(
        "SELECT DISTINCT h.run_id,r.session_id FROM hook_invocations h "
        "JOIN runs r ON r.id=h.run_id WHERE h.status IN ('intent','running')"
    ).fetchall()
    connection.execute(
        "UPDATE hook_invocations SET status='unknown',completed_at=?,"
        "result_json=coalesce(result_json,?) WHERE status IN ('intent','running')",
        (now, json.dumps({"status": "unknown", "errorCode": "hook_outcome_unknown"})),
    )
    for row in hook_runs:
        event = append_event(connection, EventType.RUN_UPDATED, now,
            {"reason": "hook_outcome_unknown"}, run_id=row["run_id"], session_id=row["session_id"])
        connection.execute("UPDATE hook_invocations SET completion_event_id=? "
            "WHERE run_id=? AND status='unknown' AND completion_event_id IS NULL", (event["eventId"], row["run_id"]))
    _recover_completed_shell_cleanup(connection, now)
    # Background commands belonged to the previous Worker and are not
    # reattached. Their Shell results become unknown below; observed_at stays
    # empty so a continued Run still receives that result.
    connection.execute("UPDATE runs SET waiting_for = NULL WHERE waiting_for IS NOT NULL")
    from eidos_runtime.persistence.automation_recovery import recover_automation_results
    recover_automation_results(connection, now)
    legacy_paused = connection.execute(
        """
        SELECT id, session_id FROM runs
        WHERE status = 'waiting_user_input'
        """
    ).fetchall()
    for row in legacy_paused:
        connection.execute(
            """
            UPDATE execution_segments
            SET status = 'failed', completed_at = ?
            WHERE run_id = ? AND status IN ('queued', 'running', 'waiting_user_input')
            """,
            (now, row["id"]),
        )
        connection.execute(
            """
            UPDATE runs
            SET status = 'interrupted', error_code = 'RUNTIME_INTERRUPTED',
                completed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'waiting_user_input'
            """,
            (now, now, row["id"]),
        )
        append_event(
            connection,
            EventType.RUN_UPDATED,
            now,
            {"reason": "legacy_wait_state_removed"},
            session_id=str(row["session_id"]),
            run_id=str(row["id"]),
        )
    connection.execute(
        """
        UPDATE async_operations
        SET status = 'interrupted',
            error_code = 'ASYNC_OPERATION_INTERRUPTED',
            completed_at = ?
        WHERE status IN ('accepted', 'running')
        """,
        (now,),
    )
    connection.execute(
        """
        CREATE TEMP TABLE requeue_model_runs AS
        SELECT r.id, r.creation_seq
        FROM runs r
        WHERE r.status = 'running'
          AND r.cancel_requested_at IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM approvals a
              WHERE a.run_id = r.id AND a.status = 'pending'
          )
          AND NOT EXISTS (
              SELECT 1 FROM durable_intents d
              WHERE d.run_id = r.id
                AND d.status IN ('running', 'uncertain', 'interrupted')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM tool_attempts t
              JOIN tool_calls c ON c.id = t.tool_call_id
              JOIN items i ON i.id = c.item_id
              WHERE i.run_id = r.id AND t.status IN ('running', 'uncertain')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM tool_calls c
              JOIN items i ON i.id = c.item_id
              WHERE i.run_id = r.id AND c.status = 'running'
          )
          AND NOT EXISTS (
              SELECT 1 FROM finalization_attempts f
              WHERE f.run_id = r.id AND f.status = 'running'
          )
        """
    )
    connection.execute("""
        CREATE TEMP TABLE resumable_input_runs AS
        SELECT r.id FROM runs r JOIN user_input_requests q ON q.run_id=r.id
        WHERE r.status IN ('running', 'waiting_input', 'queued')
          AND r.cancel_requested_at IS NULL
          AND q.status IN ('pending', 'answered', 'skipped')
          AND EXISTS (SELECT 1 FROM tool_calls t WHERE t.item_id=q.item_id AND t.status='running')
          AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN items i ON i.id=t.item_id
              WHERE i.run_id=r.id AND t.status='running' AND t.item_id != q.item_id)
          AND NOT EXISTS (SELECT 1 FROM durable_intents d WHERE d.run_id=r.id
              AND d.status IN ('running', 'uncertain', 'interrupted'))
          AND NOT EXISTS (SELECT 1 FROM tool_attempts a JOIN tool_calls t ON t.id=a.tool_call_id
              JOIN items i ON i.id=t.item_id WHERE i.run_id=r.id AND a.status IN ('running','uncertain'))
    """)
    for row in connection.execute("SELECT r.id FROM runs r JOIN resumable_input_runs s ON s.id=r.id WHERE r.status='running'").fetchall():
        transition_run(connection, row['id'], frozenset({RunStatus.RUNNING}), RunStatus.WAITING_INPUT if connection.execute("SELECT 1 FROM user_input_requests WHERE run_id=? AND status='pending'", (row['id'],)).fetchone() else RunStatus.QUEUED, 'user_input_recovered')
    connection.execute("""
        CREATE TEMP TABLE resumable_agent_runs AS
        SELECT r.id FROM runs r JOIN agent_waits w ON w.run_id=r.id
        WHERE r.status IN ('waiting_agents','running','queued') AND w.status IN ('pending','ready')
          AND r.cancel_requested_at IS NULL
          AND (w.item_id IS NULL OR EXISTS (SELECT 1 FROM tool_calls t WHERE t.item_id=w.item_id AND t.status='running' AND t.tool_name='wait_agents'))
          AND NOT EXISTS (SELECT 1 FROM tool_calls t JOIN items i ON i.id=t.item_id
              WHERE i.run_id=r.id AND t.status='running' AND (w.item_id IS NULL OR t.item_id != w.item_id))
          AND NOT EXISTS (SELECT 1 FROM durable_intents d WHERE d.run_id=r.id AND d.status IN ('running','uncertain','interrupted'))
          AND NOT EXISTS (SELECT 1 FROM tool_attempts a JOIN tool_calls t ON t.id=a.tool_call_id JOIN items i ON i.id=t.item_id
              WHERE i.run_id=r.id AND a.status IN ('running','uncertain'))
    """)
    for row in connection.execute("SELECT r.id,w.status FROM runs r JOIN resumable_agent_runs a ON a.id=r.id JOIN agent_waits w ON w.run_id=r.id WHERE r.status='running'").fetchall():
        transition_run(connection, row['id'], frozenset({RunStatus.RUNNING}), RunStatus.WAITING_AGENTS if row['status']=='pending' else RunStatus.QUEUED, 'agent_wait_recovered')
    # Only a structured approval pause with no unknown execution can resume.
    # A completed network-denied Shell carries its verified result in the
    # approval transaction, so recovery returns that result without replay.
    connection.execute("""
        CREATE TEMP TABLE resumable_approval_runs AS
        SELECT r.id FROM runs r JOIN approvals a ON a.run_id = r.id
        WHERE r.status = 'waiting_approval' AND a.status = 'pending'
          AND r.cancel_requested_at IS NULL
          AND json_type(a.request_json, '$.permissionBlockFingerprint') = 'text'
          AND NOT EXISTS (SELECT 1 FROM tool_attempts t
              JOIN tool_calls c ON c.id = t.tool_call_id JOIN items i ON i.id = c.item_id
              WHERE i.run_id = r.id AND t.status = 'running')
          AND NOT EXISTS (SELECT 1 FROM durable_intents d WHERE d.run_id = r.id
              AND d.status IN ('running', 'interrupted', 'uncertain')
              AND NOT COALESCE((d.tool_call_id = a.tool_call_id
                  AND json_extract(a.request_json, '$.kind') = 'permission_request'
                  AND json_extract(a.request_json, '$.completedResult.reconciliationRequired') = 0
                  AND json_extract(a.request_json, '$.completedResult.data.termination') = 'exit'
                  AND json_type(a.request_json, '$.completedResult.data.exitCode') = 'integer'), 0))
    """)
    connection.execute(
        "UPDATE durable_intents SET status = 'interrupted' WHERE status = 'running' "
        "AND run_id NOT IN (SELECT id FROM resumable_approval_runs)"
    )
    # An SSH exec can complete remotely before Runtime records its exit.
    # Preserve the missing result on that tool as well as on the interrupted Run.
    remote_unknown = json.dumps({
        "schemaVersion": 1, "toolContractVersion": 1, "toolName": "run_remote_shell",
        "outcome": "interrupted", "code": "runtime_interrupted",
        "summary": "Runtime restarted before recording how the remote command ended. Effects may exist.",
        "data": {}, "sideEffectsMayExist": True, "reconciliationRequired": True,
    }, separators=(",", ":"))
    connection.execute(
        """
        UPDATE tool_calls SET result_json = ?, model_result_json = ?, ui_result_json = ?
        WHERE tool_name = 'run_remote_shell' AND status = 'running' AND result_json IS NULL
          AND id IN (SELECT tool_call_id FROM durable_intents WHERE status = 'interrupted')
        """,
        (remote_unknown, remote_unknown, remote_unknown),
    )
    abandoned_shells = connection.execute(
        """SELECT t.id, t.item_id, t.result_json, i.run_id, i.session_id
           FROM tool_calls t JOIN items i ON i.id = t.item_id
           WHERE t.tool_name = 'run_shell'
             AND json_extract(t.result_json, '$.data.executionStatus') = 'running'"""
    ).fetchall()
    for shell in abandoned_shells:
        result = json.loads(shell["result_json"])
        result.update(outcome="error", code="runtime_interrupted",
                      summary="Runtime restarted; command outcome is unknown",
                      sideEffectsMayExist=True, reconciliationRequired=True)
        result["data"].pop("executionStatus", None)
        result["data"].update(exitCode=None, termination="unknown", truncated=True,
                               truncationReason="runtime_restart")
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        connection.execute(
            "UPDATE tool_calls SET result_json = ?, ui_result_json = ? WHERE id = ?",
            (encoded, encoded, shell["id"]),
        )
        connection.execute("UPDATE items SET status = 'failed', completed_at = ? WHERE id = ?", (now, shell["item_id"]))
        connection.execute(
            "UPDATE tool_attempts SET status = 'uncertain', result_code = 'runtime_interrupted', completed_at = ? WHERE tool_call_id = ? AND result_code = 'shell_running'",
            (now, shell["id"]),
        )
        append_event(connection, EventType.ITEM_COMPLETED, now, {"item_id": shell["item_id"]},
                     session_id=shell["session_id"], run_id=shell["run_id"])
    connection.execute(
        """
        UPDATE tool_attempts
        SET status = 'uncertain', completed_at = ?,
            result_code = 'runtime_interrupted'
        WHERE status = 'running'
        """,
        (now,),
    )
    reconciliation_runs = connection.execute(
        """
        SELECT DISTINCT runs.id, runs.status
        FROM runs
        WHERE runs.status IN ('running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
          AND runs.id NOT IN (SELECT id FROM resumable_approval_runs)
          AND (
              EXISTS (
                  SELECT 1 FROM durable_intents
                  WHERE durable_intents.run_id = runs.id
                    AND durable_intents.status IN ('uncertain', 'interrupted')
              )
              OR EXISTS (
                  SELECT 1
                  FROM tool_attempts
                  JOIN tool_calls ON tool_calls.id = tool_attempts.tool_call_id
                  JOIN items ON items.id = tool_calls.item_id
                  WHERE items.run_id = runs.id
                    AND tool_attempts.status = 'uncertain'
              )
          )
        """
    ).fetchall()
    for row in reconciliation_runs:
        current = RunStatus(row["status"])
        connection.execute(
            """
            UPDATE runs
            SET reconciliation_required = 1,
                reconciliation_epoch = reconciliation_epoch + 1,
                side_effects_may_exist = 1
            WHERE id = ? AND status = ?
            """,
            (row["id"], current.value),
        )
        settle_run_children(
            connection,
            str(row["id"]),
            RunStatus.INTERRUPTED,
            now,
        )
        run, _event = transition_run(
            connection,
            str(row["id"]),
            frozenset({current}),
            RunStatus.INTERRUPTED,
            "runtime_restart",
        )
        connection.execute(
            """
            UPDATE runs SET cancel_failure_code = NULL
            WHERE id = ? AND cancel_requested_at IS NOT NULL
            """,
            (row["id"],),
        )
        epoch = connection.execute(
            "SELECT reconciliation_epoch FROM runs WHERE id = ?", (row["id"],)
        ).fetchone()["reconciliation_epoch"]
        append_event(
            connection,
            EventType.RECONCILIATION_REQUIRED,
            now,
            {
                "epoch": int(epoch),
                "reason": "runtime_restart",
            },
            session_id=str(run["sessionId"]),
            run_id=str(run["id"]),
        )

    requeue_runs = connection.execute(
        "SELECT id FROM requeue_model_runs ORDER BY creation_seq"
    ).fetchall()
    for row in requeue_runs:
        run_id = str(row["id"])
        attempt = connection.execute(
            "SELECT a.* FROM model_attempts a JOIN steps s ON s.id=a.step_id "
            "WHERE s.run_id=? ORDER BY a.creation_seq DESC LIMIT 1", (run_id,),
        ).fetchone()
        if attempt is not None and attempt["request_group_id"] is not None and attempt["status"] in {"running", "failed"}:
            decision = json.loads(attempt["retry_decision_json"] or "{}")
            if attempt["status"] == "running" or decision.get("retry") is True:
                profile_json = connection.execute("SELECT model_profile_json FROM runs WHERE id=?", (run_id,)).fetchone()[0]
                profile = ModelProfileSnapshot.model_validate_json(profile_json)
                if attempt["retry_index"] >= min(6, profile.retry_max_attempts) - 1 or (attempt["retry_deadline_at"] is not None and attempt["retry_deadline_at"] <= now):
                    settle_run_children(connection, run_id, RunStatus.INTERRUPTED, now)
                    transition_run(connection, run_id, frozenset({RunStatus.RUNNING}), RunStatus.INTERRUPTED, "model_retry_exhausted_on_restart")
                    continue
                decision["resumeAfterRestart"] = True
                connection.execute(
                    "UPDATE model_attempts SET retry_decision_json=?,retry_deadline_at=COALESCE(retry_deadline_at,?) WHERE id=?",
                    (json.dumps(decision), now + int(profile.retry_recovery_window_seconds * 1000), attempt["id"]),
                )
        requeue_run_children(
            connection,
            run_id,
            now,
            "runtime_restart_requeue",
        )
        transition_run(
            connection,
            run_id,
            frozenset({RunStatus.RUNNING}),
            RunStatus.QUEUED,
            "runtime_restart_requeue",
        )

    cancel_requested = connection.execute(
        """
        SELECT id, status FROM runs
        WHERE cancel_requested_at IS NOT NULL
          AND cancel_completed_at IS NULL
          AND status IN (
              'queued', 'running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing'
          )
        """
    ).fetchall()
    for row in cancel_requested:
        settle_run_children(connection, str(row["id"]), RunStatus.CANCELED, now)
        transition_run(
            connection,
            str(row["id"]),
            frozenset({RunStatus(row["status"])}),
            RunStatus.CANCELED,
            "cancel_recovered",
        )

    active_runs = connection.execute(
        """
        SELECT id, status FROM runs
        WHERE status IN ('running', 'waiting_approval', 'waiting_input', 'waiting_agents', 'finalizing')
          AND id NOT IN (SELECT id FROM resumable_approval_runs)
          AND id NOT IN (SELECT id FROM requeue_model_runs)
          AND id NOT IN (SELECT id FROM resumable_input_runs)
          AND id NOT IN (SELECT id FROM resumable_agent_runs)
        """
    ).fetchall()
    for row in active_runs:
        settle_run_children(connection, str(row["id"]), RunStatus.INTERRUPTED, now)
        transition_run(
            connection,
            str(row["id"]),
            frozenset({RunStatus(row["status"])}),
            RunStatus.INTERRUPTED,
            "runtime_interrupted",
        )

    approvals = connection.execute(
        """
        SELECT approvals.id, approvals.run_id, runs.session_id
        FROM approvals JOIN runs ON runs.id = approvals.run_id
        WHERE approvals.status = 'pending'
          AND approvals.run_id NOT IN (SELECT id FROM resumable_approval_runs)
        """
    ).fetchall()
    for approval in approvals:
        ensure_transition(ApprovalStatus.PENDING, ApprovalStatus.INVALIDATED)
        connection.execute(
            """
            UPDATE approvals SET status = 'invalidated', decided_at = ?
            WHERE id = ? AND status = 'pending'
            """,
            (now, approval["id"]),
        )
        append_event(
            connection,
            EventType.APPROVAL_STATUS_CHANGED,
            now,
            {
                "entity_id": approval["id"],
                "previous": ApprovalStatus.PENDING.value,
                "current": ApprovalStatus.INVALIDATED.value,
                "reason": "runtime_restart",
            },
            session_id=approval["session_id"],
            run_id=approval["run_id"],
        )
    connection.execute(
        "UPDATE tool_calls SET approval_status = 'canceled' WHERE approval_status = 'pending' "
        "AND item_id NOT IN (SELECT id FROM items WHERE run_id IN (SELECT id FROM resumable_approval_runs))"
    )
    connection.execute("DROP TABLE requeue_model_runs")
    connection.execute("DROP TABLE resumable_approval_runs")
    connection.execute("UPDATE user_input_requests SET status='canceled' WHERE status='pending' AND run_id IN (SELECT id FROM runs WHERE status IN ('canceled','interrupted','failed','stopped'))")
    connection.execute("DROP TABLE resumable_input_runs")
    connection.execute("DROP TABLE IF EXISTS resumable_agent_runs")
    verify_runtime_invariants(connection)
