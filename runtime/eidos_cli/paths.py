"""Profile, CLI root and per-session directories.

Each CLI session owns ``<cli root>/sessions/<key>/``: ``state/`` is the
Runtime data directory of that session, ``cli.lock`` is held while a CLI process
uses it, and ``session.json`` is a display cache for ``eidos sessions``. The
Runtime's SQLite under ``state/`` stays the only source of truth.
"""
from __future__ import annotations

from collections.abc import Iterator, Mapping
from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import time

from eidos_cli.errors import CliError, ExitCode

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl


META_NAME = "session.json"
LOCK_NAME = "cli.lock"
STATE_NAME = "state"


def profile_directory(environment: Mapping[str, str] | None = None) -> Path:
    """The user's main Eidos data directory, read by CLI sessions as their profile."""
    env = os.environ if environment is None else environment
    configured = env.get("EIDOS_PROFILE_DIR") or env.get("EIDOS_DATA_DIR")
    return Path(configured).expanduser().resolve() if configured else (Path.home() / ".eidos").resolve()


def cli_root(environment: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environment is None else environment
    configured = env.get("EIDOS_CLI_HOME")
    return Path(configured).expanduser().resolve() if configured else profile_directory(env) / "cli"


def _private_directory(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if sys.platform != "win32":
        os.chmod(path, 0o700)
    return path


def new_key() -> str:
    return f"{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"


class SessionLock:
    """An advisory lock on ``cli.lock``; the kernel releases it if the CLI dies."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._descriptor: int | None = None

    def acquire(self) -> bool:
        descriptor = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            if sys.platform == "win32":
                msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(descriptor)
            return False
        self._descriptor = descriptor
        return True

    def release(self) -> None:
        descriptor, self._descriptor = self._descriptor, None
        if descriptor is None:
            return
        try:
            if sys.platform == "win32":
                msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
        finally:
            os.close(descriptor)

    def held_elsewhere(self) -> bool:
        """Probe without blocking; a held lock means a CLI is using the session."""
        if not self.path.exists():
            return False
        probe = SessionLock(self.path)
        if probe.acquire():
            probe.release()
            return False
        return True


@dataclass
class SessionDirectory:
    key: str
    root: Path
    ephemeral: bool = False

    @property
    def state(self) -> Path:
        return self.root / STATE_NAME

    @property
    def lock(self) -> SessionLock:
        return SessionLock(self.root / LOCK_NAME)

    def read_meta(self) -> dict[str, object]:
        try:
            value = json.loads((self.root / META_NAME).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    def write_meta(self, values: Mapping[str, object]) -> None:
        merged = {**self.read_meta(), **values, "key": self.key, "updatedAt": int(time.time() * 1000)}
        descriptor, temporary = tempfile.mkstemp(prefix=".session-", suffix=".tmp", dir=self.root)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(merged, handle, ensure_ascii=False, indent=2)
            os.replace(temporary, self.root / META_NAME)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise

    def remove(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


def create_session_directory(root: Path, *, ephemeral: bool = False) -> SessionDirectory:
    parent = _private_directory(root / ("tmp" if ephemeral else "sessions"))
    for _ in range(8):
        key = new_key()
        directory = parent / key
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            continue
        _private_directory(directory / STATE_NAME)
        return SessionDirectory(key, directory, ephemeral)
    raise CliError("无法创建会话目录。", ExitCode.UNAVAILABLE)


def iter_session_directories(root: Path) -> Iterator[SessionDirectory]:
    sessions = root / "sessions"
    if not sessions.is_dir():
        return
    for path in sorted(sessions.iterdir(), reverse=True):
        if path.is_dir() and not path.is_symlink() and (path / STATE_NAME).is_dir():
            yield SessionDirectory(path.name, path)


def find_session_directory(root: Path, key: str) -> SessionDirectory:
    exact = root / "sessions" / key
    if key and "/" not in key and exact.is_dir() and (exact / STATE_NAME).is_dir():
        return SessionDirectory(key, exact)
    matches = [entry for entry in iter_session_directories(root)
               if entry.key.startswith(key) or entry.key.endswith(key)]
    if not matches:
        raise CliError(f"找不到会话：{key}", ExitCode.USAGE)
    if len(matches) > 1:
        raise CliError(f"会话 {key} 有多个匹配：" + "、".join(entry.key for entry in matches[:5]), ExitCode.USAGE)
    return matches[0]


def latest_session_directory(root: Path, workspace: Path | None) -> SessionDirectory:
    """The most recently used session, limited to ``workspace`` when given."""
    best: tuple[int, SessionDirectory] | None = None
    for entry in iter_session_directories(root):
        meta = entry.read_meta()
        if workspace is not None and meta.get("workspace") != str(workspace):
            continue
        updated = meta.get("updatedAt")
        stamp = updated if isinstance(updated, int) else 0
        if best is None or stamp > best[0]:
            best = (stamp, entry)
    if best is None:
        raise CliError("当前目录没有可恢复的会话。", ExitCode.USAGE)
    return best[1]
