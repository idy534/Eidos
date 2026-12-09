"""CLI pieces that need no Runtime: answers, durations, session lookup, environment."""
from __future__ import annotations

import argparse
from pathlib import Path

import pytest

from eidos_cli.errors import CliError, ExitCode
from eidos_cli.exec_command import ExecController, parse_duration
from eidos_cli.host import RunState, client_version
from eidos_cli.interactive import InputCompleter, parse_approval_answer, parse_question_answer
from eidos_cli.paths import create_session_directory, find_session_directory, latest_session_directory
from eidos_cli.rpc import runtime_environment


@pytest.mark.parametrize(("text", "seconds"), [("90", 90), ("90s", 90), ("30m", 1800), ("1h30m", 5400), ("500ms", 0.5)])
def test_durations(text: str, seconds: float) -> None:
    assert parse_duration(text) == pytest.approx(seconds)


@pytest.mark.parametrize("text", ["", "0", "abc", "5x", "-3s"])
def test_invalid_durations(text: str) -> None:
    with pytest.raises(argparse.ArgumentTypeError):
        parse_duration(text)


@pytest.mark.parametrize(("text", "expected"), [
    ("y", (True, None)), ("YES", (True, None)), ("批准", (True, None)),
    ("n", (False, None)), ("no", (False, None)), ("拒绝", (False, None)),
    ("n 换成只读命令", (False, "换成只读命令")), ("拒绝：先跑测试", (False, "先跑测试")),
    ("maybe", None), ("nothing", None), ("", None),
])
def test_approval_answers(text: str, expected: tuple[bool, str | None] | None) -> None:
    assert parse_approval_answer(text) == expected


QUESTION = {
    "id": "scope", "question": "改动范围？", "type": "single_select", "recommendedOptionId": "small",
    "options": [{"id": "small", "label": "只改一处"}, {"id": "wide", "label": "全部替换"}],
}


@pytest.mark.parametrize(("text", "answer"), [
    ("2", {"questionId": "scope", "optionIds": ["wide"], "text": ""}),
    ("wide", {"questionId": "scope", "optionIds": ["wide"], "text": ""}),
    ("全部替换", {"questionId": "scope", "optionIds": ["wide"], "text": ""}),
    ("", {"questionId": "scope", "optionIds": ["small"], "text": ""}),
    ("两处都改，但先备份", {"questionId": "scope", "optionIds": [], "text": "两处都改，但先备份"}),
    ("1 2", {"questionId": "scope", "optionIds": [], "text": "1 2"}),
])
def test_question_answers(text: str, answer: dict[str, object]) -> None:
    assert parse_question_answer(QUESTION, text) == answer


def test_multi_select_and_text_questions() -> None:
    multi = {**QUESTION, "type": "multi_select", "recommendedOptionId": None}
    assert parse_question_answer(multi, "1, 2")["optionIds"] == ["small", "wide"]
    assert parse_question_answer(multi, "") is None
    free = {"id": "why", "question": "为什么？", "type": "text", "options": []}
    assert parse_question_answer(free, "") is None
    assert parse_question_answer(free, "因为") == {"questionId": "why", "optionIds": [], "text": "因为"}


def test_session_lookup_by_prefix_suffix_and_workspace(tmp_path: Path) -> None:
    root = tmp_path / "cli"
    first = create_session_directory(root)
    first.write_meta({"workspace": "/a"})
    second = create_session_directory(root)
    second.write_meta({"workspace": "/b"})

    assert find_session_directory(root, first.key).root == first.root
    assert find_session_directory(root, second.key[-6:]).root == second.root
    assert latest_session_directory(root, Path("/a")).key == first.key
    with pytest.raises(CliError) as missing:
        find_session_directory(root, "nope")
    assert missing.value.code == ExitCode.USAGE
    with pytest.raises(CliError):
        latest_session_directory(root, Path("/elsewhere"))
    assert (first.root.stat().st_mode & 0o777) == 0o700


def test_ephemeral_sessions_are_not_listed(tmp_path: Path) -> None:
    root = tmp_path / "cli"
    ephemeral = create_session_directory(root, ephemeral=True)
    ephemeral.write_meta({"workspace": "/a"})

    with pytest.raises(CliError):
        latest_session_directory(root, None)
    ephemeral.remove()
    assert not ephemeral.root.exists()


def test_runtime_environment_withholds_keys(tmp_path: Path) -> None:
    environment = runtime_environment(
        {"PATH": "/bin", "EIDOS_API_KEY": "a", "MY_KEY": "b", "npm_config_x": "c", "PYTHONHOME": "/x"},
        data_directory=tmp_path / "state", profile_directory=tmp_path / "profile", root=tmp_path, withheld=("MY_KEY",),
    )

    assert environment["PATH"] == "/bin"
    assert not {"EIDOS_API_KEY", "MY_KEY", "npm_config_x", "PYTHONHOME"} & environment.keys()
    assert environment["EIDOS_DATA_DIR"] == str(tmp_path / "state")
    assert environment["EIDOS_PROFILE_DIR"] == str(tmp_path / "profile")


def test_client_version_matches_the_runtime() -> None:
    from eidos_runtime import __version__

    assert client_version() == __version__


def test_completer_offers_commands_and_workspace_paths(tmp_path: Path) -> None:
    from prompt_toolkit.document import Document

    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").write_text("")
    (tmp_path / ".hidden").write_text("")
    completer = InputCompleter(lambda: tmp_path)

    def complete(text: str) -> list[str]:
        return [item.text for item in completer.get_completions(Document(text), None)]

    assert complete("/st") == ["/status"]
    assert complete("look at @s") == ["@src/"]
    assert complete("look at @src/m") == ["@src/main.py"]
    assert complete("look at @") == ["@src/"]
    assert complete("plain text") == []


def _controller(**fields: object) -> ExecController:
    controller = ExecController.__new__(ExecController)
    controller.forced = False
    controller.runtime_died = False
    controller.cancel_reason = None
    controller.signals = []
    for name, value in fields.items():
        setattr(controller, name, value)
    return controller


@pytest.mark.parametrize(("fields", "run", "code"), [
    ({}, {"status": "succeeded"}, ExitCode.OK),
    ({}, {"status": "failed"}, ExitCode.FAILED),
    ({}, {"status": "stopped", "stopReason": "max_steps"}, ExitCode.LIMIT_REACHED),
    ({}, {"status": "failed", "sideEffectsMayExist": True}, ExitCode.UNCERTAIN),
    ({}, {"status": "interrupted", "reconciliationRequired": True}, ExitCode.UNCERTAIN),
    ({"cancel_reason": "approval"}, {"status": "canceled"}, ExitCode.APPROVAL_BLOCKED),
    ({"cancel_reason": "input"}, {"status": "canceled"}, ExitCode.INPUT_REQUIRED),
    ({"cancel_reason": "timeout"}, {"status": "canceled"}, ExitCode.LIMIT_REACHED),
    ({"cancel_reason": "sigint"}, {"status": "canceled"}, ExitCode.SIGINT),
    ({"cancel_reason": "sigterm"}, {"status": "canceled"}, ExitCode.SIGTERM),
    # Cancel arrived too late: the Run's own outcome wins.
    ({"cancel_reason": "timeout"}, {"status": "succeeded"}, ExitCode.OK),
    ({"runtime_died": True}, {"status": "running"}, ExitCode.UNCERTAIN),
    ({"forced": True}, {"status": "running"}, ExitCode.UNCERTAIN),
    ({"forced": True, "signals": [2, 2]}, {"status": "running"}, ExitCode.SIGINT),
])
def test_exit_codes(fields: dict[str, object], run: dict[str, object], code: ExitCode) -> None:
    assert _controller(**fields)._exit_code(RunState({"id": "r", **run})) == code
