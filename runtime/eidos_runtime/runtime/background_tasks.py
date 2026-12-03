"""Background Shell commands: entry rules and the Run-side view of their state.

A background command is an ordinary run_shell session of this Run. Its
process, permissions, Durable Intent, cancellation and result commit stay with
the Shell runtime; this module only decides when a running command becomes a
background command and records the exit of its started process.
"""
from __future__ import annotations

from collections.abc import Callable

from eidos_runtime.db.database import CommittedMutation
from eidos_runtime.domain.background_tasks import BackgroundOrigin
from eidos_runtime.persistence.background_tasks import BackgroundTaskRepository
from eidos_runtime.runtime.shell_process_manager import ShellProcessManager


# An explicit background command waits only long enough to catch an
# immediate failure such as a missing executable.
EXPLICIT_BACKGROUND_YIELD_MS = 1_000


def background_origin(result: dict[str, object], *, explicit: bool) -> BackgroundOrigin | None:
    """Whether a run_shell result that returned while running becomes background.

    PIPE commands move to the background on their own. A terminal session
    usually waits for input, so it does so only when the model asks. A command
    that already exited and left only its own background processes is a
    service, which the Run still stops when it ends.
    """
    data = result.get("data")
    if not isinstance(data, dict) or data.get("executionStatus") != "running":
        return None
    if data.get("backgroundProcesses") is True or result.get("reconciliationRequired") is True:
        return None
    if explicit:
        return "explicit"
    return "auto" if data.get("transport") == "pipe" else None


def mark_background(result: dict[str, object], origin: BackgroundOrigin) -> dict[str, object]:
    data = result["data"]
    assert isinstance(data, dict)
    session_id = data.get("sessionId")
    return {
        **result,
        "summary": (
            f"The command is still running in the background (sessionId {session_id}). "
            "Its result will be delivered when it exits; do not poll. Continue with independent work, "
            "or end your turn if nothing else remains; this Run resumes when the command finishes."
        ),
        "data": {**data, "background": origin},
    }


def sync_background(
    repository: BackgroundTaskRepository,
    publish: Callable[[CommittedMutation[None]], object],
    run_id: str,
    manager: ShellProcessManager,
) -> dict[str, str]:
    """Record started processes that exited; return commands still awaited.

    The result maps Shell session ids to ToolCall ids. A command whose session
    is no longer live is not awaited: its final result is being committed, and
    the completion transaction still refuses to finish before it is delivered.
    """
    awaited: dict[str, str] = {}
    for shell_session_id, tool_call_id in repository.awaited_shell_sessions(run_id).items():
        exited, exit_code = manager.leader_exit(shell_session_id)
        if exited:
            publish(repository.record_leader_exit(tool_call_id, exit_code))
        elif manager.awaiting(shell_session_id):
            awaited[shell_session_id] = tool_call_id
    return awaited
