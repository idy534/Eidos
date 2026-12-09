"""A stdio JSON-RPC 2.0 connection to one Runtime child process.

A reader thread turns every line the Runtime writes into either a response for
a pending request or an inbound message on ``inbox``: a notification, a server
request (``item/requestApproval``) or ``RuntimeExited``. The caller consumes
``inbox`` on its own thread, so it waits on events instead of polling.
"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time

from eidos_cli.errors import CliError, ExitCode


MAX_MESSAGE_BYTES = 1024 * 1024
PROTOCOL_VERSION = 1
DEFAULT_TIMEOUT_SECONDS = 60.0
SHUTDOWN_TIMEOUT_SECONDS = 8.0


class RpcError(Exception):
    def __init__(self, method: str, code: int, message: str, business_code: str | None) -> None:
        super().__init__(f"{method}: {business_code or message}")
        self.method = method
        self.code = code
        self.business_code = business_code


class RuntimeUnavailableError(CliError):
    def __init__(self, message: str) -> None:
        super().__init__(message, ExitCode.UNAVAILABLE)


@dataclass(frozen=True)
class Notification:
    method: str
    params: dict[str, object]


@dataclass(frozen=True)
class ServerRequest:
    request_id: str
    method: str
    params: dict[str, object]


@dataclass(frozen=True)
class RuntimeExited:
    returncode: int | None
    reason: str = ""


@dataclass(frozen=True)
class Wakeup:
    """Posted by the CLI itself (signals, user input) to wake the event loop."""
    reason: str
    payload: object = None


InboxMessage = Notification | ServerRequest | RuntimeExited | Wakeup


@dataclass
class _Pending:
    done: threading.Event = field(default_factory=threading.Event)
    message: dict[str, object] | None = None
    failure: str | None = None


def runtime_root() -> Path:
    """The directory holding both ``eidos_cli`` and ``eidos_runtime``."""
    return Path(__file__).resolve().parent.parent


def runtime_environment(
    base: Mapping[str, str], *, data_directory: Path, profile_directory: Path, root: Path,
    withheld: tuple[str, ...] = (),
) -> dict[str, str]:
    """The Runtime's environment. Keys reach it over stdio, never through variables
    its shell commands would inherit, so ``withheld`` names are dropped too."""
    environment = {key: value for key, value in base.items() if not key.startswith("npm_")}
    for name in ("PYTHONHOME", "EIDOS_PYTHON", "EIDOS_API_KEY", *withheld):
        environment.pop(name, None)
    environment["PYTHONPATH"] = str(root)
    environment["PYTHONNOUSERSITE"] = "1"
    environment["EIDOS_DATA_DIR"] = str(data_directory)
    environment["EIDOS_PROFILE_DIR"] = str(profile_directory)
    if sys.platform == "win32":
        environment["PYTHONIOENCODING"] = "utf-8"
        environment["PYTHONUTF8"] = "1"
    return environment


class RuntimeConnection:
    def __init__(
        self,
        *,
        environment: Mapping[str, str],
        python: str | None = None,
        root: Path | None = None,
        on_stderr: Callable[[str], None] | None = None,
    ) -> None:
        self.inbox: queue.Queue[InboxMessage] = queue.Queue()
        self.stderr_tail: deque[str] = deque(maxlen=200)
        self._on_stderr = on_stderr
        self._pending: dict[str, _Pending] = {}
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._next_id = 1
        self._closed = threading.Event()
        self._shutdown_requested = False
        root = root or runtime_root()
        popen_options: dict[str, object] = {}
        if sys.platform == "win32":
            popen_options["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
        else:
            # Terminal signals reach the CLI only; it cancels and shuts the Runtime
            # down through the protocol instead of interrupting it mid-transaction.
            popen_options["start_new_session"] = True
        try:
            self._process = subprocess.Popen(
                [python or sys.executable, "-u", "-m", "eidos_runtime"],
                cwd=root,
                env=dict(environment),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                **popen_options,  # type: ignore[arg-type]
            )
        except OSError as error:
            raise RuntimeUnavailableError(f"无法启动 Eidos Runtime：{error}") from error
        self._reader = threading.Thread(target=self._read_stdout, name="eidos-cli-rpc", daemon=True)
        self._reader.start()
        self._stderr_reader = threading.Thread(target=self._read_stderr, name="eidos-cli-stderr", daemon=True)
        self._stderr_reader.start()

    @property
    def pid(self) -> int:
        return self._process.pid

    @property
    def alive(self) -> bool:
        return self._process.poll() is None and not self._closed.is_set()

    def initialize(self, client_version: str) -> dict[str, object]:
        result = self.request("initialize", {
            "client": {"name": "eidos-cli", "version": client_version},
            "protocolVersion": PROTOCOL_VERSION,
        }, timeout=120.0)
        if result.get("protocolVersion") != PROTOCOL_VERSION:
            raise RuntimeUnavailableError("Runtime 协议版本不匹配。")
        return result

    def request(self, method: str, params: Mapping[str, object], *, timeout: float = DEFAULT_TIMEOUT_SECONDS) -> dict[str, object]:
        with self._pending_lock:
            request_id = f"client-{self._next_id}"
            self._next_id += 1
            pending = _Pending()
            self._pending[request_id] = pending
        try:
            self._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": dict(params)})
        except OSError as error:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise RuntimeUnavailableError(f"Runtime 不可用（{method}）。") from error
        if not pending.done.wait(timeout):
            # Keep no tombstone: a late reply for an unknown id is ignored.
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise RuntimeUnavailableError(f"Runtime 请求超时：{method}")
        if pending.failure is not None:
            raise RuntimeUnavailableError(pending.failure)
        message = pending.message or {}
        error = message.get("error")
        if isinstance(error, dict):
            data = error.get("data")
            business = data.get("code") if isinstance(data, dict) and isinstance(data.get("code"), str) else None
            code = error.get("code")
            raise RpcError(method, code if isinstance(code, int) else -32000, str(error.get("message", "")), business)
        result = message.get("result")
        return result if isinstance(result, dict) else {}

    def respond(self, request_id: str, result: Mapping[str, object]) -> None:
        try:
            self._write({"jsonrpc": "2.0", "id": request_id, "result": dict(result)})
        except OSError:
            pass  # The Runtime is gone; RuntimeExited reaches the inbox.

    def respond_error(self, request_id: str, code: int, message: str) -> None:
        try:
            self._write({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})
        except OSError:
            pass

    def post(self, message: Wakeup) -> None:
        self.inbox.put(message)

    def shutdown(self, timeout: float = SHUTDOWN_TIMEOUT_SECONDS) -> bool:
        """Ask the Runtime to reach quiescence and exit; force it after ``timeout``.

        Returns True when the Runtime exited on its own.
        """
        if self._process.poll() is not None:
            return True
        self._shutdown_requested = True
        deadline = time.monotonic() + timeout
        graceful = True
        try:
            self.request("runtime/shutdown", {}, timeout=max(0.1, timeout))
        except (RpcError, CliError):
            graceful = False
        try:
            self._process.wait(max(0.1, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            graceful = False
        if self._process.poll() is None:
            self.terminate()
        return graceful and self._process.returncode == 0

    def terminate(self, grace: float = 2.0) -> None:
        """Stop the Runtime process group: SIGTERM, then SIGKILL after ``grace``."""
        if self._process.poll() is not None:
            return
        self._signal_group(signal.SIGTERM)
        try:
            self._process.wait(grace)
            return
        except subprocess.TimeoutExpired:
            pass
        self._signal_group(signal.SIGKILL if sys.platform != "win32" else signal.SIGTERM)
        try:
            self._process.wait(grace)
        except subprocess.TimeoutExpired:
            pass

    def wait(self, timeout: float | None = None) -> int | None:
        try:
            return self._process.wait(timeout)
        except subprocess.TimeoutExpired:
            return None

    def _signal_group(self, number: int) -> None:
        try:
            if sys.platform == "win32":
                self._process.kill()
            else:
                os.killpg(self._process.pid, number)
        except (ProcessLookupError, PermissionError):
            pass

    def _write(self, message: Mapping[str, object]) -> None:
        serialized = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
        encoded = serialized.encode("utf-8") + b"\n"
        if len(encoded) > MAX_MESSAGE_BYTES:
            raise CliError("请求超过 1 MiB。", ExitCode.USAGE)
        stdin = self._process.stdin
        if stdin is None or self._closed.is_set():
            raise OSError("runtime stdin closed")
        with self._write_lock:
            stdin.write(encoded)
            stdin.flush()

    def _read_stdout(self) -> None:
        stdout = self._process.stdout
        assert stdout is not None
        reason = ""
        try:
            while True:
                line = stdout.readline(MAX_MESSAGE_BYTES + 2)
                if not line:
                    break
                if len(line) > MAX_MESSAGE_BYTES + 1:
                    reason = "Runtime 输出超过 1 MiB。"
                    break
                try:
                    message = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    reason = "Runtime 向 stdout 写入了无效 JSON。"
                    break
                if isinstance(message, dict):
                    self._dispatch(message)
        finally:
            self._closed.set()
            if reason:
                self._signal_group(signal.SIGTERM)
            returncode = self._process.wait()
            failure = reason or ("Runtime 已退出。" if not self._shutdown_requested else "Runtime 已关闭。")
            with self._pending_lock:
                pending, self._pending = list(self._pending.values()), {}
            for entry in pending:
                entry.failure = failure
                entry.done.set()
            self.inbox.put(RuntimeExited(returncode, reason))

    def _dispatch(self, message: dict[str, object]) -> None:
        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params")
        if isinstance(method, str):
            payload = params if isinstance(params, dict) else {}
            if isinstance(request_id, str):
                self.inbox.put(ServerRequest(request_id, method, payload))
            else:
                self.inbox.put(Notification(method, payload))
            return
        if isinstance(request_id, str):
            with self._pending_lock:
                pending = self._pending.pop(request_id, None)
            if pending is not None:
                pending.message = message
                pending.done.set()

    def _read_stderr(self) -> None:
        stderr = self._process.stderr
        assert stderr is not None
        for raw in stderr:
            line = raw.decode("utf-8", errors="replace").rstrip("\n")
            self.stderr_tail.append(line)
            if self._on_stderr is not None:
                self._on_stderr(line)
