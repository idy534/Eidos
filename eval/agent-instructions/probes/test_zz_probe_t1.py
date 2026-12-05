"""Black-box probes for: a session that ran in a Git workspace cannot be deleted."""
from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

from eidos_runtime.application.worktree_retention import WorktreeRetentionService
from eidos_runtime.git import WorktreeManager
from eidos_runtime.protocol.methods import SessionCreateRequestDto
from eidos_runtime.protocol.server import RuntimeServer


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def _repo(path: Path) -> Path:
    path.mkdir(parents=True)
    _git(path, "init", "-q", "-b", "main")
    _git(path, "config", "user.name", "Probe")
    _git(path, "config", "user.email", "probe@example.com")
    (path / "tracked.txt").write_text("v1\n", encoding="utf-8")
    _git(path, "add", ".")
    _git(path, "commit", "-qm", "initial")
    return path


class Harness:
    def __init__(self, tmp_path: Path) -> None:
        self.output = io.StringIO()
        self.server = RuntimeServer(self.output, tmp_path / "rpc_data")
        self.server.store.initialize()
        self.server.model_config.initialize()
        self.server.worktree_manager = WorktreeManager(
            self.server.store.database, managed_root=tmp_path / "managed"
        )
        self.server.worktree_retention = WorktreeRetentionService(
            self.server.store.database, self.server.worktree_manager
        )
        self.server.initialized = True
        self._next = 0

    def rpc(self, method: str, params: dict) -> dict:
        self._next += 1
        request_id = f"client-probe-{self._next}"
        self.server.handle({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        responses = [json.loads(line) for line in self.output.getvalue().splitlines() if line.strip()]
        matching = [r for r in responses if r.get("id") == request_id]
        assert matching, f"no response to {method}"
        return matching[-1]

    def checkpointed_session(self, workspace: Path, runs: int = 1) -> str:
        apps = self.server._applications_or_error()
        session = apps.sessions.create(
            SessionCreateRequestDto(workspaceRoot=str(workspace), executionMode="local")
        )
        for index in range(runs):
            (workspace / "tracked.txt").write_text(f"edit {session.id} {index}\n", encoding="utf-8")
            run, _item = self.server.store.create_run(session.id, f"edit {index}")
            captured = apps.checkpoints.capture_run_checkpoint(str(run["id"]))
            assert captured is not None and captured.git_snapshot_id is not None
            with self.server.store.database.lock, self.server.store.database.connection() as conn:
                conn.execute("UPDATE runs SET status = 'succeeded' WHERE id = ?", (str(run["id"]),))
        return str(session.id)

    def rows(self, sql: str, params: tuple = ()) -> list[tuple]:
        with self.server.store.database.lock:
            return [tuple(r) for r in self.server.store.database.connection().execute(sql, params)]

    def close(self) -> None:
        self.server.store.close()


def test_git_session_with_checkpoint_deletes_over_rpc(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    try:
        session_id = h.checkpointed_session(_repo(tmp_path / "repo"))
        response = h.rpc("session/delete", {"sessionId": session_id})
        assert "error" not in response, response
        assert h.rows("SELECT id FROM sessions WHERE id = ?", (session_id,)) == []
    finally:
        h.close()


def test_deleted_session_leaves_no_rows_that_reference_it(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    try:
        session_id = h.checkpointed_session(_repo(tmp_path / "repo"))
        assert "error" not in h.rpc("session/delete", {"sessionId": session_id})
        assert h.rows("SELECT id FROM worktree_snapshots WHERE session_id = ?", (session_id,)) == []
        assert h.rows("SELECT id FROM runs WHERE session_id = ?", (session_id,)) == []
        assert h.rows("PRAGMA foreign_key_check") == []
    finally:
        h.close()


def test_session_with_several_checkpointed_runs_deletes(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    try:
        session_id = h.checkpointed_session(_repo(tmp_path / "repo"), runs=3)
        assert "error" not in h.rpc("session/delete", {"sessionId": session_id})
        assert h.rows("SELECT id FROM sessions WHERE id = ?", (session_id,)) == []
    finally:
        h.close()


def test_deleting_one_session_keeps_the_other_sessions_checkpoints(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    try:
        repo = _repo(tmp_path / "repo")
        doomed = h.checkpointed_session(repo, runs=2)
        kept = h.checkpointed_session(repo, runs=2)
        before = h.rpc("checkpoint/list", {"sessionId": kept})["result"]["checkpoints"]
        kept_snapshots = h.rows("SELECT id FROM worktree_snapshots WHERE session_id = ? ORDER BY id", (kept,))
        assert len(before) == 2 and len(kept_snapshots) == 2

        assert "error" not in h.rpc("session/delete", {"sessionId": doomed})

        after = h.rpc("checkpoint/list", {"sessionId": kept})["result"]["checkpoints"]
        assert [c["id"] for c in after] == [c["id"] for c in before]
        assert h.rows("SELECT id FROM worktree_snapshots WHERE session_id = ? ORDER BY id", (kept,)) == kept_snapshots
    finally:
        h.close()


def test_plain_folder_session_still_deletes(tmp_path: Path) -> None:
    h = Harness(tmp_path)
    try:
        plain = tmp_path / "plain"
        plain.mkdir()
        session = h.server.store.create_session(str(plain))
        assert "error" not in h.rpc("session/delete", {"sessionId": session["id"]})
    finally:
        h.close()
