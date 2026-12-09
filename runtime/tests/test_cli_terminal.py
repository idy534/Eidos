"""The interactive terminal driven through a real pseudo-terminal."""
from __future__ import annotations

from collections.abc import Iterator
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import sys
import termios
import time

import pytest

pytestmark = [pytest.mark.integration, pytest.mark.platform]

REPO = Path(__file__).resolve().parents[2]
ANSI = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>]")


class Terminal:
    def __init__(self, workspace: Path, home: Path, profile: Path, fixture: str, *arguments: str) -> None:
        environment = {key: value for key, value in os.environ.items() if not key.startswith("EIDOS_")}
        environment.update({
            "PYTHONPATH": str(REPO / "runtime"), "EIDOS_CLI_HOME": str(home), "EIDOS_PROFILE_DIR": str(profile),
            "EIDOS_FAKE_MODEL": fixture, "EIDOS_PROJECTLESS_ROOT": os.environ["EIDOS_PROJECTLESS_ROOT"],
            "TERM": "xterm-256color", "PROMPT_TOOLKIT_NO_CPR": "1",
        })
        self.master, follower = pty.openpty()
        fcntl.ioctl(follower, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
        self.process = subprocess.Popen(
            [sys.executable, "-m", "eidos_cli", *arguments], cwd=workspace, env=environment,
            stdin=follower, stdout=follower, stderr=follower, close_fds=True, start_new_session=True,
        )
        os.close(follower)
        self.output = b""

    @property
    def text(self) -> str:
        return ANSI.sub(b"", self.output).decode("utf-8", "replace")

    def expect(self, pattern: str, timeout: float = 45) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if re.search(pattern, self.text):
                return
            ready, _, _ = select.select([self.master], [], [], 0.2)
            if ready:
                try:
                    chunk = os.read(self.master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                self.output += chunk
        raise AssertionError(f"{pattern!r} never appeared:\n{self.text[-2000:]}")

    def send(self, text: str) -> None:
        os.write(self.master, text.encode())

    def close(self, timeout: float = 30) -> int:
        try:
            return self.process.wait(timeout)
        finally:
            if self.process.poll() is None:
                self.process.kill()
            os.close(self.master)


@pytest.fixture
def directories(tmp_path: Path) -> Iterator[tuple[Path, Path, Path]]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "README.md").write_text("hello\n", encoding="utf-8")
    profile = tmp_path / "profile"
    profile.mkdir(mode=0o700)
    yield workspace, tmp_path / "cli-home", profile


def _shell_pid(workspace: Path, timeout: float = 30) -> int:
    marker = workspace / "cli-shell.pid"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if marker.exists() and marker.read_text().strip():
            return int(marker.read_text())
        time.sleep(0.1)
    raise AssertionError("the long shell command never started")


def _drain(terminal: Terminal) -> None:
    try:
        terminal.expect(r"会话已保存", timeout=20)
    except AssertionError:
        pass


def test_conversation_and_slash_commands(directories: tuple[Path, Path, Path]) -> None:
    terminal = Terminal(*directories, "cli-chat", "-m", "deepseek-flash")
    terminal.expect("›")
    terminal.send("你好\r")
    terminal.expect("第 1 轮回答")
    terminal.send("/status\r")
    terminal.expect("Runtime")
    terminal.send("再来一轮\r")
    terminal.expect("第 2 轮回答")
    terminal.send("/exit\r")
    _drain(terminal)

    assert terminal.close() == 0
    assert "会话已保存：eidos resume" in terminal.text


def test_approval_is_answered_at_the_prompt(directories: tuple[Path, Path, Path]) -> None:
    terminal = Terminal(*directories, "network-shell", "-m", "deepseek-flash")
    terminal.expect("›")
    terminal.send("go\r")
    terminal.expect("需要审批")
    terminal.send("maybe\r")
    terminal.expect("请输入 y 批准")
    terminal.send("y\r")
    terminal.expect("已批准")
    terminal.expect("network approval")
    terminal.send("\x04")

    assert terminal.close() == 0


def test_question_is_answered_by_number(directories: tuple[Path, Path, Path]) -> None:
    terminal = Terminal(*directories, "cli-input", "-m", "deepseek-flash")
    terminal.expect("›")
    terminal.send("go\r")
    terminal.expect("问题 1/1")
    terminal.send("2\r")
    terminal.expect("已按回答继续")
    terminal.send("\x04")

    assert terminal.close() == 0


def test_ctrl_c_cancels_the_run_and_keeps_the_session(directories: tuple[Path, Path, Path]) -> None:
    workspace = directories[0]
    terminal = Terminal(*directories, "cli-long-shell", "-m", "deepseek-flash")
    terminal.expect("›")
    terminal.send("go\r")
    terminal.expect("sleep 60")
    shell = _shell_pid(workspace)
    terminal.send("\x03")
    terminal.expect("已取消")
    terminal.send("/status\r")
    terminal.expect("状态\\s+空闲")
    terminal.send("\x04")

    assert terminal.close() == 0
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(shell, 0)
        except ProcessLookupError:
            break
        time.sleep(0.1)
    else:
        raise AssertionError("the shell outlived the canceled Run")


def test_exit_while_running_cancels_first(directories: tuple[Path, Path, Path]) -> None:
    workspace = directories[0]
    terminal = Terminal(*directories, "cli-long-shell", "-m", "deepseek-flash")
    terminal.expect("›")
    terminal.send("go\r")
    terminal.expect("sleep 60")
    shell = _shell_pid(workspace)
    terminal.send("\x04")

    assert terminal.close(60) == 0
    with pytest.raises(ProcessLookupError):
        time.sleep(0.5)
        os.kill(shell, 0)


def test_resume_shows_the_saved_session(directories: tuple[Path, Path, Path]) -> None:
    first = Terminal(*directories, "cli-chat", "-m", "deepseek-flash")
    first.expect("›")
    first.send("你好\r")
    first.expect("第 1 轮回答")
    first.send("\x04")
    assert first.close() == 0
    key = re.search(r"会话 (\d{8}-\d{6}-[0-9a-f]{6})", first.text).group(1)

    second = Terminal(*directories, "cli-chat", "resume", key[-6:])
    second.expect("已恢复")
    second.send("\x04")

    assert second.close() == 0
    assert key in second.text


def test_interactive_mode_needs_a_terminal(directories: tuple[Path, Path, Path]) -> None:
    workspace, home, profile = directories
    environment = {**os.environ, "PYTHONPATH": str(REPO / "runtime"), "EIDOS_CLI_HOME": str(home),
                   "EIDOS_PROFILE_DIR": str(profile)}
    result = subprocess.run([sys.executable, "-m", "eidos_cli"], cwd=workspace, env=environment,
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)

    assert result.returncode == 2
    assert "eidos exec" in result.stderr
