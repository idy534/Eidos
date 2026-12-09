"""``eidos exec`` end to end: the real CLI drives a real Runtime over stdio."""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest

pytestmark = [pytest.mark.integration, pytest.mark.platform]

REPO = Path(__file__).resolve().parents[2]
SECRET = "sk-cli-exec-never-on-disk-41d2"


@dataclass
class Cli:
    workspace: Path
    home: Path
    profile: Path

    def environment(self, fixture: str, extra: dict[str, str] | None = None) -> dict[str, str]:
        environment = {key: value for key, value in os.environ.items() if not key.startswith("EIDOS_")}
        environment.update({
            "PYTHONPATH": str(REPO / "runtime"),
            "EIDOS_CLI_HOME": str(self.home),
            "EIDOS_PROFILE_DIR": str(self.profile),
            "EIDOS_FAKE_MODEL": fixture,
            "EIDOS_PROJECTLESS_ROOT": os.environ["EIDOS_PROJECTLESS_ROOT"],
        })
        environment.update(extra or {})
        return environment

    def command(self, *arguments: str) -> list[str]:
        return [sys.executable, "-m", "eidos_cli", *arguments]

    def run(self, *arguments: str, fixture: str = "1", stdin: str = "", timeout: float = 90,
            extra: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            self.command(*arguments), cwd=self.workspace, env=self.environment(fixture, extra),
            input=stdin, capture_output=True, text=True, timeout=timeout,
        )

    def start(self, *arguments: str, fixture: str) -> subprocess.Popen[str]:
        return subprocess.Popen(
            self.command(*arguments), cwd=self.workspace, env=self.environment(fixture),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )

    def wait_for_shell(self, process: subprocess.Popen[str], timeout: float = 60) -> int:
        marker = self.workspace / "cli-shell.pid"
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if marker.exists() and marker.read_text().strip():
                return int(marker.read_text())
            assert process.poll() is None, process.communicate()
            time.sleep(0.1)
        raise AssertionError("the long shell command never started")


@pytest.fixture
def cli(tmp_path: Path) -> Iterator[Cli]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "README.md").write_text("hello\n", encoding="utf-8")
    profile = tmp_path / "profile"
    profile.mkdir(mode=0o700)
    yield Cli(workspace.resolve(), (tmp_path / "cli-home").resolve(), profile.resolve())


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _gone(pid: int, timeout: float = 10) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _alive(pid):
            return True
        time.sleep(0.1)
    return False


def _json(result: subprocess.CompletedProcess[str]) -> dict[str, object]:
    return json.loads(result.stdout)


def test_text_output_prints_only_the_final_answer(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "read the readme")

    assert result.returncode == 0, result.stderr
    assert result.stdout == "Fake model completed after reading README.md.\n"
    assert "read_file README.md" in result.stderr
    assert "eidos exec resume" in result.stderr


def test_json_result_and_last_message_file(cli: Cli) -> None:
    output = cli.workspace.parent / "last.txt"
    result = cli.run("exec", "-m", "deepseek-flash", "--output-format", "json", "-o", str(output), "read")

    payload = _json(result)
    assert result.returncode == 0
    assert payload["status"] == "succeeded" and payload["exitCode"] == 0
    assert payload["uncertainEffects"] is False
    assert output.read_text(encoding="utf-8") == payload["finalMessage"]
    session = cli.home / "sessions" / str(payload["sessionKey"])
    meta = json.loads((session / "session.json").read_text(encoding="utf-8"))
    assert meta["sessionId"] == payload["sessionId"]
    assert meta["workspace"] == str(cli.workspace)
    assert meta["lastStatus"] == "succeeded"


def test_stream_json_is_one_event_per_line_ending_with_the_result(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--output-format", "stream-json", "read")

    events = [json.loads(line) for line in result.stdout.splitlines()]
    kinds = [event["type"] for event in events]
    assert result.returncode == 0
    assert kinds[:2] == ["session.started", "run.started"]
    assert events[0]["schema"] == "eidos.exec/v1"
    assert kinds[-2:] == ["run.completed", "result"]
    assert "item.delta" in kinds
    tools = [event["item"]["tool"]["name"] for event in events
             if event["type"] == "item.completed" and "tool" in event["item"]]
    assert tools == ["read_file"]


def test_approval_is_denied_when_nobody_can_answer(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--output-format", "stream-json", "go", fixture="network-shell")

    events = [json.loads(line) for line in result.stdout.splitlines()]
    resolved = [event for event in events if event["type"] == "approval.resolved"]
    assert result.returncode == 0, result.stderr
    assert [event["decision"] for event in resolved] == ["reject"]
    assert events[-1]["deniedApprovals"] == 1
    commands = [event["item"] for event in events
                if event["type"] == "item.completed" and event["item"]["kind"] == "command_execution"]
    assert commands and all(item["status"] != "completed" for item in commands)


def test_on_approval_fail_stops_with_exit_3(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--on-approval", "fail", "--output-format", "json", "go",
                     fixture="network-shell")

    payload = _json(result)
    assert result.returncode == 3
    assert payload["exitCode"] == 3 and payload["cancelReason"] == "approval"
    assert "需要审批" in result.stderr


def test_question_is_skipped_by_default(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "go", fixture="cli-input")

    assert result.returncode == 0, result.stderr
    assert result.stdout == "已按回答继续。\n"
    assert "跳过" in result.stderr


def test_on_input_fail_stops_with_exit_4(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--on-input", "fail", "go", fixture="cli-input")

    assert result.returncode == 4
    assert "改动范围" in result.stderr


@pytest.mark.parametrize(("number", "code"), [(signal.SIGINT, 130), (signal.SIGTERM, 143)])
def test_signal_cancels_the_run_and_its_shell(cli: Cli, number: int, code: int) -> None:
    process = cli.start("exec", "-m", "deepseek-flash", "--output-format", "json", "go", fixture="cli-long-shell")
    shell = cli.wait_for_shell(process)

    process.send_signal(number)
    stdout, stderr = process.communicate(timeout=60)

    assert process.returncode == code, stderr
    payload = json.loads(stdout)
    assert payload["status"] == "canceled"
    assert _gone(shell), "the sandboxed shell outlived the canceled Run"


def test_timeout_cancels_with_exit_5(cli: Cli) -> None:
    started = time.monotonic()
    result = cli.run("exec", "-m", "deepseek-flash", "--timeout", "5s", "go", fixture="cli-long-shell")

    assert result.returncode == 5, result.stderr
    assert "--timeout" in result.stderr
    assert time.monotonic() - started < 45
    marker = cli.workspace / "cli-shell.pid"
    if marker.exists():  # A loaded machine may time out before the shell starts.
        assert _gone(int(marker.read_text()))


def test_runtime_death_mid_run_is_reported_as_uncertain(cli: Cli) -> None:
    process = cli.start("exec", "-m", "deepseek-flash", "--output-format", "json", "go", fixture="cli-long-shell")
    shell = cli.wait_for_shell(process)
    children = subprocess.run(["pgrep", "-P", str(process.pid)], capture_output=True, text=True).stdout.split()
    try:
        assert len(children) == 1
        os.kill(int(children[0]), signal.SIGKILL)
        stdout, stderr = process.communicate(timeout=60)

        assert process.returncode == 6, stderr
        assert json.loads(stdout)["uncertainEffects"] is True
    finally:
        if _alive(shell):
            os.kill(shell, signal.SIGKILL)


def test_resume_last_continues_the_same_session(cli: Cli) -> None:
    first = _json(cli.run("exec", "-m", "deepseek-flash", "--output-format", "json", "first", fixture="cli-chat"))
    second = cli.run("exec", "resume", "--last", "--output-format", "json", "second", fixture="cli-chat")

    payload = _json(second)
    assert second.returncode == 0, second.stderr
    assert (payload["sessionKey"], payload["sessionId"]) == (first["sessionKey"], first["sessionId"])
    assert payload["runId"] != first["runId"]


def test_session_in_use_is_unavailable(cli: Cli) -> None:
    first = _json(cli.run("exec", "-m", "deepseek-flash", "--output-format", "json", "first", fixture="cli-chat"))
    lock_path = cli.home / "sessions" / str(first["sessionKey"]) / "cli.lock"
    descriptor = os.open(lock_path, os.O_RDWR)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = cli.run("exec", "resume", str(first["sessionKey"]), "again", fixture="cli-chat")
    finally:
        os.close(descriptor)

    assert result.returncode == 7
    assert "正被另一个" in result.stderr


def test_ephemeral_session_leaves_nothing_behind(cli: Cli) -> None:
    result = cli.run("exec", "--ephemeral", "-m", "deepseek-flash", "--output-format", "json", "hi", fixture="cli-chat")

    assert result.returncode == 0, result.stderr
    assert _json(result)["sessionKey"] == ""
    assert not any((cli.home / "sessions").glob("*")) if (cli.home / "sessions").exists() else True
    assert not any((cli.home / "tmp").iterdir())


def test_api_key_from_environment_never_reaches_disk(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--api-key-env", "CLI_TEST_KEY", "--output-format", "json", "read",
                     extra={"CLI_TEST_KEY": SECRET})

    assert result.returncode == 0, result.stderr
    assert _json(result)["status"] == "succeeded"
    for root in (cli.home, cli.profile):
        for path in root.rglob("*"):
            if path.is_file():
                assert SECRET.encode() not in path.read_bytes(), path


def test_prompt_from_stdin(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "-", stdin="read the readme\n")

    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("Fake model completed")


@pytest.mark.parametrize(("arguments", "stdin", "message"), [
    (("exec", "-m", "deepseek-flash"), "", "为空"),
    (("exec", "--approval", "full-access", "x"), "", "--dangerously-full-access"),
    (("exec", "hi"), "", "没有可用的模型"),
    (("exec", "--api-key-env", "CLI_MISSING_KEY", "-m", "deepseek-flash", "hi"), "", "CLI_MISSING_KEY"),
])
def test_usage_errors_exit_2(cli: Cli, arguments: tuple[str, ...], stdin: str, message: str) -> None:
    result = cli.run(*arguments, stdin=stdin)

    assert result.returncode == 2, result.stderr
    assert message in result.stderr


def test_changed_files_are_reported(cli: Cli) -> None:
    result = cli.run("exec", "-m", "deepseek-flash", "--output-format", "json", "write", fixture="write")

    assert result.returncode == 0, result.stderr
    assert _json(result)["changedFiles"] == ["approved.txt"]
    assert (cli.workspace / "approved.txt").exists()


def test_failure_before_a_run_is_still_machine_readable(cli: Cli) -> None:
    result = cli.run("exec", "--output-format", "json", "hi")

    assert result.returncode == 2
    assert _json(result) == {"status": "error", "exitCode": 2, "error": _json(result)["error"]}
    assert "没有可用的模型" in _json(result)["error"]
