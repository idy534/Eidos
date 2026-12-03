from __future__ import annotations

from io import StringIO
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest

from eidos_runtime.application.sessions import SessionApplication
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.git import WorktreeManager
from eidos_runtime.git.commit_message import (
    CommitMessageDraft,
    clean_commit_message,
    commit_patch_preview,
)
from eidos_runtime.protocol import server as server_module
from eidos_runtime.protocol.methods import (
    SessionCreateRequestDto,
    SessionGitSuggestCommitMessageRequestDto,
)
from eidos_runtime.protocol.server import RuntimeServer
from eidos_runtime.sandbox.seatbelt import SeatbeltSelfTestResult

from test_git_staging_and_hunks import _git, _init_repo


class _Generator:
    def __init__(self, reply: str | Exception = "feat(app): rework edge lines") -> None:
        self.reply = reply
        self.calls: list[tuple[str, CommitMessageDraft]] = []

    def __call__(
        self, model_id: str, draft: CommitMessageDraft, cancel: threading.Event
    ) -> str:
        assert isinstance(cancel, threading.Event)
        self.calls.append((model_id, draft))
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


def _session(
    tmp_path: Path, generator: _Generator | None
) -> tuple[SessionStore, SessionApplication, Path, str]:
    repo = _init_repo(tmp_path / "repo")
    store = SessionStore(tmp_path / "data")
    store.initialize()
    app = SessionApplication(
        store,
        scan_text=lambda value: value,
        worktree_manager=WorktreeManager(
            store.database, managed_root=tmp_path / "worktrees"
        ),
        commit_message_generator=generator,
    )
    session = app.create(
        SessionCreateRequestDto(workspaceRoot=str(repo), executionMode="local")
    )
    return store, app, repo, session.id


def _edit(repo: Path) -> None:
    lines = [f"line {i}" for i in range(1, 21)]
    lines[1] = "line 2 staged"
    (repo / "app.py").write_text("\n".join(lines) + "\n", encoding="utf-8")
    _git(repo, "add", "app.py")
    lines[18] = "line 19 unstaged"
    (repo / "app.py").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (repo / "notes.md").write_text("fresh notes\n", encoding="utf-8")


def _suggest(app: SessionApplication, session_id: str, **fields: object):
    return app.git_suggest_commit_message(
        SessionGitSuggestCommitMessageRequestDto(sessionId=session_id, **fields)
    )


def test_model_message_describes_everything_the_commit_flow_will_record(
    tmp_path: Path,
) -> None:
    generator = _Generator("```\nfeat(app): rework edge lines\n\n\n- keep notes\n```")
    store, app, repo, session_id = _session(tmp_path, generator)
    try:
        _edit(repo)
        result = _suggest(app, session_id, includeUnstaged=True, modelId="model-a")

        assert result.to_json_value() == {
            "message": "feat(app): rework edge lines\n\n- keep notes",
            "source": "model",
        }
        [(model_id, draft)] = generator.calls
        assert model_id == "model-a"
        assert draft.paths == ("app.py", "notes.md")
        assert draft.untracked_paths == frozenset({"notes.md"})
        assert "+line 2 staged" in draft.patch
        assert "+line 19 unstaged" in draft.patch
        assert "+fresh notes" in draft.patch
        assert draft.truncated is False
    finally:
        store.close()


def test_staged_only_request_sends_only_the_index_to_the_model(tmp_path: Path) -> None:
    generator = _Generator()
    store, app, repo, session_id = _session(tmp_path, generator)
    try:
        _edit(repo)
        result = _suggest(app, session_id, includeUnstaged=False, modelId="model-a")

        assert result.source == "model"
        [(_model_id, draft)] = generator.calls
        assert draft.paths == ("app.py",)
        assert "+line 2 staged" in draft.patch
        assert "line 19 unstaged" not in draft.patch
        assert "fresh notes" not in draft.patch
    finally:
        store.close()


@pytest.mark.parametrize(
    "reply", [RuntimeError("provider down"), TimeoutError("deadline"), "  \n```\n```"]
)
def test_model_failure_or_empty_output_falls_back_to_the_heuristic(
    tmp_path: Path, reply: str | Exception
) -> None:
    store, app, repo, session_id = _session(tmp_path, _Generator(reply))
    try:
        _edit(repo)
        result = _suggest(app, session_id, includeUnstaged=True, modelId="model-a")

        assert result.source == "heuristic"
        assert result.message.startswith("feat: update app.py, notes.md")
    finally:
        store.close()


def test_without_a_model_id_the_generator_is_not_called(tmp_path: Path) -> None:
    generator = _Generator()
    store, app, repo, session_id = _session(tmp_path, generator)
    try:
        _edit(repo)
        result = _suggest(app, session_id, includeUnstaged=True)

        assert result.source == "heuristic"
        assert generator.calls == []
    finally:
        store.close()


def test_patch_preview_drops_binary_payloads_and_clips_on_line_boundaries() -> None:
    patch = "\n".join([
        "diff --git a/logo.png b/logo.png",
        "GIT binary patch",
        "literal 12",
        "zcmeAS@N?(olHy`uVBq!ia0vp^",
        "",
        "diff --git a/app.py b/app.py",
        "+changed",
    ])
    preview, clipped = commit_patch_preview(patch)
    assert preview == "\n".join([
        "diff --git a/logo.png b/logo.png",
        "Binary file changed",
        "diff --git a/app.py b/app.py",
        "+changed",
    ])
    assert clipped is False

    preview, clipped = commit_patch_preview("first line\nsecond line\n", limit=15)
    assert (preview, clipped) == ("first line", True)


def test_clean_commit_message_strips_fences_quotes_and_controls() -> None:
    assert clean_commit_message('"fix(ui): close dialog"') == "fix(ui): close dialog"
    assert clean_commit_message("```text\nfeat: a\u0007dd\n\n\n\nbody\n```") == "feat: add\n\nbody"
    assert clean_commit_message("\n\n   \n") == ""


class _CommitModel:
    def __init__(self, reply: str = "fix(app): adjust edge lines", *, block: bool = False) -> None:
        self.reply = reply
        self.block = block
        self.calls: list[dict[str, object]] = []

    @property
    def profile_snapshot(self) -> SimpleNamespace:
        return SimpleNamespace(max_output_tokens=8192)

    def generate_title(self, user_input: str, cancel: threading.Event, *, language: str | None = None) -> str:
        return "unused"

    def complete(self, context, cancel, on_text_delta, *, instructions, allow_tools=True,
                 tool_definitions=(), max_output_tokens=None, required_tool=None):
        self.calls.append({
            "prompt": context[0]["content"],
            "instructions": instructions,
            "allow_tools": allow_tools,
            "max_output_tokens": max_output_tokens,
        })
        if self.block:
            cancel.wait()
            raise RuntimeError("canceled")
        return SimpleNamespace(text=self.reply)


def _runtime_session(tmp_path: Path, model: _CommitModel) -> tuple[RuntimeServer, StringIO, Path, str]:
    repo = _init_repo(tmp_path / "repo")
    output = StringIO()
    server = RuntimeServer(output, data_directory=tmp_path / "data", model=model)
    with patch(
        "eidos_runtime.protocol.server.run_seatbelt_self_test",
        return_value=SeatbeltSelfTestResult(True, ("test",), ()),
    ):
        server.dispatch({
            "jsonrpc": "2.0", "id": "client-init", "method": "initialize",
            "params": {"client": {"name": "test", "version": "1"}, "protocolVersion": 1},
        })
    assert _reply(output, "client-init").get("result") is not None
    session = server._applications_or_error().sessions.create(
        SessionCreateRequestDto(workspaceRoot=str(repo), executionMode="local")
    )
    return server, output, repo, session.id


def _reply(output: StringIO, request_id: str, timeout: float = 5.0) -> dict[str, object]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for line in output.getvalue().splitlines():
            message = json.loads(line)
            if message.get("id") == request_id:
                return message
        time.sleep(0.01)
    raise AssertionError(f"no response for {request_id}")


def _suggest_over_rpc(server: RuntimeServer, output: StringIO, params: dict[str, object]):
    request_id = f"client-{uuid4()}"
    server.dispatch({
        "jsonrpc": "2.0", "id": request_id,
        "method": "session/gitSuggestCommitMessage", "params": params,
    })
    return _reply(output, request_id)


def _shutdown(server: RuntimeServer, output: StringIO) -> None:
    server.dispatch({"jsonrpc": "2.0", "id": "client-shutdown", "method": "runtime/shutdown", "params": {}})
    assert _reply(output, "client-shutdown").get("result") == {}


@pytest.mark.integration
def test_runtime_generates_with_the_requested_model_and_redacts_credentials(
    tmp_path: Path,
) -> None:
    model = _CommitModel()
    server, output, repo, session_id = _runtime_session(tmp_path, model)
    try:
        token = "Bearer " + "a1b2c3d4" * 4
        (repo / "client.py").write_text(f"HEADERS = {{'Authorization': '{token}'}}\n")
        reply = _suggest_over_rpc(
            server, output,
            {"sessionId": session_id, "includeUnstaged": True, "modelId": "model-a"},
        )

        assert reply["result"] == {"message": "fix(app): adjust edge lines", "source": "model"}
        [call] = model.calls
        assert call["allow_tools"] is False
        assert call["max_output_tokens"] == server_module.COMMIT_MESSAGE_MAX_OUTPUT_TOKENS
        assert "A client.py" in str(call["prompt"])
        assert token not in str(call["prompt"])
        assert "[REDACTED:bearer_token]" in str(call["prompt"])
    finally:
        _shutdown(server, output)


@pytest.mark.integration
def test_runtime_falls_back_when_the_model_misses_the_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server_module, "COMMIT_MESSAGE_TIMEOUT_SECONDS", 0.05)
    model = _CommitModel(block=True)
    server, output, repo, session_id = _runtime_session(tmp_path, model)
    try:
        (repo / "notes.md").write_text("fresh notes\n", encoding="utf-8")
        reply = _suggest_over_rpc(server, output, {"sessionId": session_id, "modelId": "model-a"})

        assert reply["result"] == {"message": "docs: add notes.md", "source": "heuristic"}
        assert len(model.calls) == 1
    finally:
        _shutdown(server, output)
