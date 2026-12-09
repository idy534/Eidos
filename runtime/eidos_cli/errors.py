"""Exit codes shared by every CLI command."""
from __future__ import annotations

from enum import IntEnum


class ExitCode(IntEnum):
    OK = 0
    FAILED = 1
    USAGE = 2
    APPROVAL_BLOCKED = 3
    INPUT_REQUIRED = 4
    LIMIT_REACHED = 5
    UNCERTAIN = 6
    UNAVAILABLE = 7
    SIGINT = 130
    SIGTERM = 143


class CliError(Exception):
    """A failure the CLI reports on stderr and turns into an exit code."""

    def __init__(self, message: str, code: ExitCode = ExitCode.FAILED) -> None:
        super().__init__(message)
        self.code = code
