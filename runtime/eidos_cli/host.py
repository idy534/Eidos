"""One CLI session: its directory, its Runtime process and its Runs.

``SessionHost`` owns the setup both front ends share (session directory and
lock, Runtime start, model resolution, project and session) and the protocol
calls of a Run. Front ends consume ``next_event`` and decide how to render
events and answer approvals or questions.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import queue
import re
import threading
import time
import uuid

from eidos_cli.errors import CliError, ExitCode
from eidos_cli.paths import (
    SessionDirectory,
    cli_root,
    create_session_directory,
    find_session_directory,
    latest_session_directory,
    profile_directory,
)
from eidos_cli.rpc import (
    InboxMessage,
    Notification,
    RpcError,
    RuntimeConnection,
    RuntimeExited,
    ServerRequest,
    runtime_environment,
    runtime_root,
)


MCP_PLUGIN_NAME = "eidos-cli-mcp"
MCP_CONNECT_SECONDS = 15.0
_SERVER_ID = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
TERMINAL_RUN_STATUSES = frozenset({"succeeded", "failed", "stopped", "canceled", "interrupted"})
APPROVAL_MODES = {"manual": "manual", "auto-review": "auto_review", "full-access": "full_access"}
FULL_ACCESS_CONFIRMATION = "full-access-v1"
REASONING_SELECTIONS = ("none", "thinking", "low", "medium", "high", "xhigh", "max")
_BUSINESS_MESSAGES = {
    "MODEL_NOT_CONFIGURED": "模型未配置或不可用。用 -m 选择已配置的模型，或加 --api-key-env 提供 Key。",
    "MODEL_REASONING_SELECTION_INVALID": "该模型不支持所选的推理档位。",
    "STORAGE_HEALTH_ONLY": "会话数据不可用，Runtime 只能报告健康状态。",
    "RUNTIME_DRAINING": "Runtime 正在关闭。",
    "PROFILE_READ_ONLY": "CLI 只读取 Desktop 的模型配置，不能修改。",
}


def client_version() -> str:
    """The Runtime release this CLI ships with, read without importing it."""
    try:
        text = (runtime_root() / "eidos_runtime" / "__init__.py").read_text(encoding="utf-8")
    except OSError:
        return "unknown"
    match = re.search(r'__version__\s*=\s*"([^"]+)"', text)
    return match.group(1) if match else "unknown"


def describe_rpc_error(error: RpcError) -> str:
    code = error.business_code
    if code in _BUSINESS_MESSAGES:
        return f"{_BUSINESS_MESSAGES[code]}（{code}）"
    if code:
        return f"{error.method} 失败：{code}"
    if error.code == -32602:
        return f"{error.method} 参数无效。"
    return f"{error.method} 失败：{error}"


@dataclass(frozen=True)
class InputNeeded:
    """A ``request_user_input`` question set the Run is waiting on."""
    request: dict[str, object]


HostEvent = InboxMessage | InputNeeded


@dataclass
class HostOptions:
    workspace: Path
    model: str | None = None
    api_key_env: str | None = None
    reasoning: str | None = None
    approval: str = "manual"
    allow_no_shell: bool = False
    ephemeral: bool = False
    resume: str | None = None          # a session key or prefix
    resume_last: bool = False
    model_config: Path | None = None   # a model/create body for an OpenAI-compatible endpoint
    mcp_config: Path | None = None     # {"mcpServers": {...}} connected for this session
    allowed_tools: tuple[str, ...] | None = None
    unattended: bool = False           # nobody answers questions (eidos exec)


@dataclass
class RunState:
    run: dict[str, object]
    final_message: str = ""
    changed_files: list[str] = field(default_factory=list)

    @property
    def id(self) -> str:
        return str(self.run["id"])

    @property
    def status(self) -> str:
        return str(self.run.get("status", ""))

    @property
    def terminal(self) -> bool:
        return self.status in TERMINAL_RUN_STATUSES


class SessionHost:
    def __init__(self, options: HostOptions, *, environment: Mapping[str, str] | None = None) -> None:
        self.options = options
        self.environment = dict(os.environ if environment is None else environment)
        self.directory: SessionDirectory | None = None
        self.connection: RuntimeConnection | None = None
        self.runtime_version = ""
        self.shell_available = False
        self.session_id = ""
        self.workspace = options.workspace
        self.model_id = ""
        self.approval_mode = APPROVAL_MODES[options.approval]
        self.reasoning = options.reasoning
        self.resumed = False
        self.title = ""
        self.runs: dict[str, RunState] = {}
        self.active_run_id: str | None = None
        self._lock = None
        self._seen_inputs: set[str] = set()
        self._state_lock = threading.RLock()

    # ----- setup -----

    def open(self) -> None:
        meta = self.open_runtime_only()
        directory = self.directory
        assert directory is not None
        if not self.shell_available and not self.options.allow_no_shell:
            raise CliError(
                "Shell 沙盒不可用（Seatbelt 自检失败，常见原因是已经运行在另一个沙盒里）。"
                "Eidos 不会在沙盒外运行命令；如需在没有 Shell 的情况下继续，加 --allow-no-shell。",
                ExitCode.UNAVAILABLE,
            )
        if self.resumed and self.options.mcp_config is not None:
            raise CliError("恢复的会话沿用创建时的 MCP 配置，不能再加 --mcp-config。", ExitCode.USAGE)
        if self.resumed:
            self.session_id = self._existing_session(meta)
        else:
            self.session_id = self._create_session()
        self.model_id = self._resolve_model(meta)
        if self.options.mcp_config is not None:
            self._connect_mcp(self.options.mcp_config)
        directory.write_meta({
            "workspace": str(self.workspace), "sessionId": self.session_id, "model": self.model_id,
            **({} if self.resumed else {"createdAt": int(time.time() * 1000)}),
        })
        self.title = str(meta.get("title", "")) if isinstance(meta.get("title"), str) else ""

    def open_runtime_only(self) -> dict[str, object]:
        """Lock the session directory and start an initialized Runtime; returns its metadata."""
        root = cli_root(self.environment)
        profile = profile_directory(self.environment)
        if self.options.resume_last:
            directory = latest_session_directory(root, self.workspace)
        elif self.options.resume:
            directory = find_session_directory(root, self.options.resume)
        else:
            directory = create_session_directory(root, ephemeral=self.options.ephemeral)
        self.resumed = bool(self.options.resume or self.options.resume_last)
        lock = directory.lock
        if not lock.acquire():
            raise CliError(f"会话 {directory.key} 正被另一个 eidos 进程使用。", ExitCode.UNAVAILABLE)
        self._lock = lock
        self.directory = directory
        meta = directory.read_meta()
        if self.resumed and isinstance(meta.get("workspace"), str):
            self.workspace = Path(str(meta["workspace"]))
        self.connection = RuntimeConnection(environment=runtime_environment(
            self.environment, data_directory=directory.state, profile_directory=profile, root=runtime_root(),
            withheld=(self.options.api_key_env,) if self.options.api_key_env else (),
        ))
        try:
            initialized = self.connection.initialize(client_version())
        except RpcError as error:
            raise CliError(describe_rpc_error(error), ExitCode.UNAVAILABLE) from error
        except CliError as error:
            tail = "\n".join(list(self.connection.stderr_tail)[-3:])
            raise CliError(f"{error}" + (f"\n{tail}" if tail else ""), ExitCode.UNAVAILABLE) from error
        self.runtime_version = str(initialized.get("runtimeVersion", ""))
        capabilities = initialized.get("capabilities")
        self.shell_available = bool(isinstance(capabilities, dict) and capabilities.get("runShell"))
        health = self.request("runtime/health", {})
        if health.get("state") != "ready":
            raise CliError(f"会话数据不可用：{health.get('state')}", ExitCode.UNAVAILABLE)
        return meta

    def _create_session(self) -> str:
        workspace = self.workspace
        if not workspace.is_dir():
            raise CliError(f"目录不存在：{workspace}", ExitCode.USAGE)
        project = self.request("project/create", {
            "name": workspace.name or str(workspace), "workspaceRoot": str(workspace),
            "operationId": str(uuid.uuid4()),
        })
        session = self.request("session/create", {
            "projectId": project["id"], "executionMode": "local", "operationId": str(uuid.uuid4()),
        })
        return str(session["id"])

    def _existing_session(self, meta: Mapping[str, object]) -> str:
        listed = self.request("session/list", {"limit": 200})
        sessions = listed.get("items") if isinstance(listed.get("items"), list) else []
        ids = [str(entry["id"]) for entry in sessions if isinstance(entry, dict) and isinstance(entry.get("id"), str)]
        wanted = meta.get("sessionId")
        if isinstance(wanted, str) and wanted in ids:
            return wanted
        if len(ids) == 1:
            return ids[0]
        raise CliError("会话目录中没有可恢复的会话。", ExitCode.UNAVAILABLE)

    def _resolve_model(self, meta: Mapping[str, object]) -> str:
        wanted = self.options.model or self.environment.get("EIDOS_MODEL") or None
        key_variable = self.options.api_key_env or ("EIDOS_API_KEY" if self.environment.get("EIDOS_API_KEY") else None)
        if self.options.model_config is not None:
            if self.options.model:
                raise CliError("-m 与 --model-config 只能选一个。", ExitCode.USAGE)
            return self._register_model_config(self.options.model_config, key_variable)
        if wanted is None and self.resumed and isinstance(meta.get("model"), str):
            wanted = str(meta["model"])
        if key_variable:
            key = self.environment.get(key_variable, "").strip()
            if not key:
                raise CliError(f"环境变量 {key_variable} 为空。", ExitCode.USAGE)
            if not wanted:
                raise CliError("提供 Key 时需要同时用 -m 指定模型。", ExitCode.USAGE)
            return self._register_memory_model(wanted, key)
        listed = self.request("model/list", {})
        models = [entry for entry in listed.get("models", []) if isinstance(entry, dict)] \
            if isinstance(listed.get("models"), list) else []
        if wanted:
            folded = wanted.casefold()
            for field_name in ("id", "name", "modelId"):
                for entry in models:
                    value = entry.get(field_name)
                    if isinstance(value, str) and value.casefold() == folded:
                        return str(entry["id"])
            return wanted  # The Runtime decides; run/start reports MODEL_NOT_CONFIGURED.
        default = listed.get("defaultModelId")
        if isinstance(default, str) and default:
            return default
        raise CliError(
            "没有可用的模型。在 Desktop 中配置模型，或使用 -m <模型> --api-key-env <环境变量名>。",
            ExitCode.USAGE,
        )

    def _register_memory_model(self, wanted: str, key: str) -> str:
        presets = self.request("model/presets", {})
        folded = wanted.casefold()
        for provider in presets.get("providers", []) if isinstance(presets.get("providers"), list) else []:
            if not isinstance(provider, dict):
                continue
            for model in provider.get("models", []) if isinstance(provider.get("models"), list) else []:
                if isinstance(model, dict) and str(model.get("id", "")).casefold() == folded:
                    created = self.request("model/create", {
                        "provider": provider["id"], "modelId": model["id"], "apiKey": key, "persist": False,
                    })
                    return str(created["id"])
        raise CliError(
            f"内置模型目录中没有 {wanted}。运行 eidos models 查看可用模型；自定义提供商请先在 Desktop 中配置。",
            ExitCode.USAGE,
        )

    def _register_model_config(self, path: Path, key_variable: str | None) -> str:
        """Register a model/create body (an OpenAI-compatible endpoint) in Runtime memory only."""
        try:
            spec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise CliError(f"无法读取模型配置 {path}：{error}", ExitCode.USAGE) from error
        if (not isinstance(spec, dict) or not isinstance(spec.get("provider"), str)
                or not isinstance(spec.get("modelId"), str) or "apiKey" in spec or "persist" in spec):
            raise CliError("模型配置需要 provider 与 modelId；Key 用 --api-key-env 传入，不写在文件里。", ExitCode.USAGE)
        key = ""
        if key_variable:
            key = self.environment.get(key_variable, "").strip()
            if not key:
                raise CliError(f"环境变量 {key_variable} 为空。", ExitCode.USAGE)
        created = self.request("model/create", {**spec, "apiKey": key, "persist": False})
        return str(created["id"])

    def _connect_mcp(self, path: Path) -> None:
        """Import ``{"mcpServers": ...}`` as a session plugin and connect every server."""
        try:
            config = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise CliError(f"无法读取 MCP 配置 {path}：{error}", ExitCode.USAGE) from error
        servers = config.get("mcpServers") if isinstance(config, dict) else None
        if not isinstance(servers, dict) or not servers or not all(
            isinstance(name, str) and _SERVER_ID.fullmatch(name) for name in servers
        ):
            raise CliError("MCP 配置需要 mcpServers，服务名只能用小写字母、数字、- 和 _。", ExitCode.USAGE)
        assert self.directory is not None
        plugin = self.directory.root / "mcp-plugin"
        plugin.mkdir(mode=0o700, exist_ok=True)
        (plugin / "plugin.json").write_text(json.dumps({"name": MCP_PLUGIN_NAME, "version": "1.0.0"}), encoding="utf-8")
        (plugin / "mcp.json").write_text(json.dumps({"mcpServers": servers}, ensure_ascii=False), encoding="utf-8")
        imported = self.request("plugin/import", {"sourcePath": str(plugin), "operationId": str(uuid.uuid4())})
        plugin_id = str(imported["id"])
        self.request("plugin/setEnabled", {"pluginId": plugin_id, "enabled": True, "operationId": str(uuid.uuid4())})
        for server_id in servers:
            state = self.request("mcp/connection", {
                "pluginId": plugin_id, "serverId": server_id, "action": "connect", "operationId": str(uuid.uuid4()),
            })
            deadline = time.monotonic() + MCP_CONNECT_SECONDS
            while state.get("status") == "connecting" and time.monotonic() < deadline:
                time.sleep(0.2)
                state = self.request("mcp/connection", {"pluginId": plugin_id, "serverId": server_id})
            if state.get("status") != "connected":
                detail = state.get("errorCode") or state.get("status")
                raise CliError(f"MCP 服务 {server_id} 连接失败：{detail}", ExitCode.UNAVAILABLE)

    # ----- protocol -----

    def request(self, method: str, params: Mapping[str, object], *, timeout: float = 60.0) -> dict[str, object]:
        connection = self._connection()
        try:
            return connection.request(method, params, timeout=timeout)
        except RpcError as error:
            raise CliError(describe_rpc_error(error), ExitCode.FAILED) from error

    def _connection(self) -> RuntimeConnection:
        if self.connection is None:
            raise CliError("Runtime 尚未启动。", ExitCode.UNAVAILABLE)
        return self.connection

    def start_run(self, prompt: str, *, work_mode: str = "execute") -> RunState:
        params: dict[str, object] = {
            "sessionId": self.session_id, "userInput": prompt, "modelId": self.model_id,
            "operationId": str(uuid.uuid4()), "approvalMode": self.approval_mode, "workMode": work_mode,
        }
        if self.reasoning:
            params["reasoningSelection"] = self.reasoning
        if self.approval_mode == "full_access":
            params["fullAccessConfirmation"] = FULL_ACCESS_CONFIRMATION
        if self.options.allowed_tools:
            params["allowedTools"] = list(self.options.allowed_tools)
        if self.options.unattended:
            params["unattended"] = True
        run = self.request("run/start", params)
        state = self._track(run)
        self.active_run_id = state.id
        if self.directory is not None:
            self.directory.write_meta({"lastPrompt": prompt[:200], "lastStatus": state.status})
        return state

    def steer(self, text: str) -> bool:
        """Fold ``text`` into the active Run; returns False when it runs next instead."""
        target = self.active_run_id
        queued = self.request("run/start", {
            "sessionId": self.session_id, "userInput": text, "modelId": self.model_id,
            "operationId": str(uuid.uuid4()), "approvalMode": self.approval_mode, "workMode": "execute",
            **({"fullAccessConfirmation": FULL_ACCESS_CONFIRMATION} if self.approval_mode == "full_access" else {}),
            **({"allowedTools": list(self.options.allowed_tools)} if self.options.allowed_tools else {}),
            **({"unattended": True} if self.options.unattended else {}),
        })
        state = self._track(queued)
        if target is None or state.id == target or state.status != "queued":
            self.active_run_id = state.id
            return False
        try:
            self.request("run/steerQueued", {
                "sessionId": self.session_id, "runId": state.id, "targetRunId": target,
                "expectedUserInput": text, "operationId": str(uuid.uuid4()),
            })
        except CliError:
            return False  # The queued Run starts after the active one.
        self.runs.pop(state.id, None)
        return True

    def cancel(self, run_id: str | None = None) -> None:
        run_id = run_id or self.active_run_id
        if run_id is None:
            return
        try:
            self.request("run/cancel", {"runId": run_id, "operationId": str(uuid.uuid4())}, timeout=15.0)
        except CliError:
            pass  # The Run may have finished already; run/completed decides.

    def approve(self, request_id: str, approved: bool, feedback: str | None = None) -> None:
        result: dict[str, object] = {"decision": "approve" if approved else "reject"}
        if not approved and feedback:
            result["feedback"] = feedback.encode("utf-8")[:1900].decode("utf-8", errors="ignore")
        self._connection().respond(request_id, result)

    def answer_input(self, request_id: str, response: Mapping[str, object]) -> None:
        self.request("planning/answer", {"requestId": request_id, "response": dict(response)})

    def context_usage(self, run_id: str) -> dict[str, object] | None:
        try:
            usage = self.request("context/usage", {"runId": run_id}, timeout=10.0)
        except CliError:
            return None
        snapshot = usage.get("contextUsage")
        return snapshot if isinstance(snapshot, dict) and snapshot else None

    def export_run(self, run_id: str) -> dict[str, object]:
        """Every item of one Run, oldest first, with full tool texts instead of hashes."""
        items: dict[str, dict[str, object]] = {}
        run: dict[str, object] | None = None
        before: str | None = None
        for _page in range(64):
            params: dict[str, object] = {"sessionId": self.session_id, "itemLimit": 200}
            if before:
                params["beforeItemId"] = before
            page = self.request("session/read", params)
            for entry in page.get("runs", []) if isinstance(page.get("runs"), list) else []:
                if isinstance(entry, dict) and entry.get("id") == run_id:
                    run = run or entry
            for item in page.get("items", []) if isinstance(page.get("items"), list) else []:
                if isinstance(item, dict) and item.get("runId") == run_id:
                    items[str(item["id"])] = item
            previous = page.get("previousItemId")
            if not isinstance(previous, str) or not previous:
                break
            before = previous
        ordered = sorted(items.values(), key=lambda item: item.get("ordinal") if isinstance(item.get("ordinal"), int) else 0)
        for item in ordered:
            call = item.get("toolCall")
            if not isinstance(call, dict):
                continue
            for field_name, hash_key, target in (("result", "resultHash", call), ("diff", "changeDiffHash", call),
                                                 ("content", "contentHash", item)):
                digest = (item if field_name == "content" else call).get(hash_key)
                if isinstance(digest, str) and digest:
                    text = self._read_tool_text(str(call["id"]), field_name, digest)
                    target[{"result": "resultJson", "diff": "changeDiff", "content": "content"}[field_name]] = text
        return {"sessionId": self.session_id, "runId": run_id, "run": run, "items": ordered}

    def _read_tool_text(self, tool_call_id: str, field_name: str, digest: str) -> str:
        parts: list[str] = []
        offset = 0
        for _page in range(256):
            page = self.request("toolCall/readText", {
                "sessionId": self.session_id, "toolCallId": tool_call_id, "field": field_name,
                "sha256": digest, "offset": offset,
            })
            parts.append(str(page.get("content", "")))
            offset = int(page.get("nextOffset", 0))
            if offset >= int(page.get("totalCharacters", 0)):
                break
        return "".join(parts)

    def next_event(self, timeout: float | None = None) -> HostEvent | None:
        """The next event for this session, or None when ``timeout`` passes."""
        connection = self._connection()
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
            try:
                message = connection.inbox.get(timeout=remaining) if remaining != 0.0 else connection.inbox.get_nowait()
            except queue.Empty:
                return None
            event = self._observe(message)
            if event is not None:
                return event

    def _observe(self, message: InboxMessage) -> HostEvent | None:
        if isinstance(message, ServerRequest):
            if message.method != "item/requestApproval":
                self._connection().respond_error(message.request_id, -32601, "Method not found")
                return None
            return message
        if not isinstance(message, Notification):
            return message
        params = message.params
        session_id = params.get("sessionId")
        if isinstance(session_id, str) and self.session_id and session_id != self.session_id:
            return None
        run = params.get("run")
        if message.method in {"run/started", "run/updated", "run/completed"} and isinstance(run, dict):
            state = self._track(run)
            if message.method == "run/completed" and self.directory is not None:
                self.directory.write_meta({"lastStatus": state.status})
            # A question asked while later calls of the same step wait keeps the Run
            # running, so any update of a running Run may carry one (Desktop re-reads
            # planning on every notification for the same reason).
            if state.status == "waiting_input" or (message.method == "run/updated" and state.status == "running"):
                pending = self._pending_input(state.id)
                if pending is not None:
                    return InputNeeded(pending)
        elif message.method == "item/completed" and isinstance(params.get("item"), dict):
            self._record_item(params["item"])
        elif message.method == "session/titleUpdated" and isinstance(params.get("title"), str):
            self.title = str(params["title"])
            if self.directory is not None:
                self.directory.write_meta({"title": self.title})
        return message

    def _pending_input(self, run_id: str) -> dict[str, object] | None:
        # The notification that announces a question may be the Run's last one before
        # it blocks, so a failed read is retried instead of waiting for another.
        planning: dict[str, object] | None = None
        for attempt in range(3):
            try:
                planning = self.request("planning/read", {"sessionId": self.session_id})
                break
            except CliError:
                if attempt < 2:
                    time.sleep(0.2)
        if planning is None:
            return None
        questions = planning.get("questions") if isinstance(planning.get("questions"), list) else []
        for request in questions:
            if (isinstance(request, dict) and request.get("runId") == run_id and request.get("status") == "pending"
                    and isinstance(request.get("id"), str) and request["id"] not in self._seen_inputs):
                self._seen_inputs.add(str(request["id"]))
                return request
        return None

    def _track(self, run: Mapping[str, object]) -> RunState:
        run_id = str(run.get("id", ""))
        with self._state_lock:
            state = self.runs.get(run_id)
            if state is None:
                state = RunState(dict(run))
                self.runs[run_id] = state
            elif not state.terminal:
                # A late notification never moves a finished Run back.
                state.run = dict(run)
            if state.terminal and self.active_run_id == run_id:
                self.active_run_id = None
            elif not state.terminal and state.status != "queued":
                self.active_run_id = run_id
            return state

    def select_model(self, wanted: str) -> tuple[str, bool]:
        """Switch the model for later Runs; returns (model ID, found among configured models)."""
        listed = self.request("model/list", {})
        models = [entry for entry in listed.get("models", []) if isinstance(entry, dict)] \
            if isinstance(listed.get("models"), list) else []
        folded = wanted.casefold()
        for field_name in ("id", "name", "modelId"):
            for entry in models:
                value = entry.get(field_name)
                if isinstance(value, str) and value.casefold() == folded:
                    self.model_id = str(entry["id"])
                    break
            else:
                continue
            break
        else:
            self.model_id = wanted
        if self.directory is not None:
            self.directory.write_meta({"model": self.model_id})
        return self.model_id, self.model_id != wanted or any(entry.get("id") == wanted for entry in models)

    def _record_item(self, item: dict[str, object]) -> None:
        from eidos_cli.events import changed_paths

        state = self.runs.get(str(item.get("runId", "")))
        if state is None:
            return
        if item.get("kind") == "assistant_message" and item.get("status") == "completed":
            content = item.get("content")
            if isinstance(content, str) and content.strip():
                state.final_message = content
        for path in changed_paths(item):
            if path not in state.changed_files:
                state.changed_files.append(path)

    # ----- teardown -----

    def close(self, *, force: bool = False) -> bool:
        """Shut the Runtime down; returns True when it reached quiescence by itself."""
        graceful = True
        connection, self.connection = self.connection, None
        if connection is not None:
            if force:
                connection.terminate()
                graceful = False
            else:
                graceful = connection.shutdown()
        if self._lock is not None:
            self._lock.release()
            self._lock = None
        if self.directory is not None and self.directory.ephemeral:
            self.directory.remove()
        return graceful

    @property
    def runtime_exited(self) -> bool:
        return self.connection is None or not self.connection.alive


def is_runtime_exit(event: HostEvent | None) -> bool:
    return isinstance(event, RuntimeExited)
