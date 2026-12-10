"""``eidos exec``: one non-interactive Run with machine-readable output."""
from __future__ import annotations

import argparse
from collections.abc import Callable
import json
import os
from pathlib import Path
import re
import signal
import sys
import threading
import time
from typing import TextIO

from eidos_cli.errors import CliError, ExitCode
from eidos_cli.events import (
    SCHEMA,
    describe_approval,
    describe_item,
    project_approval,
    project_item,
    project_questions,
)
from eidos_cli.host import HostOptions, InputNeeded, RunState, SessionHost
from eidos_cli.rpc import Notification, RuntimeExited, ServerRequest, Wakeup


MAX_PROMPT_CHARACTERS = 64 * 1024
CANCEL_GRACE_SECONDS = 8.0
DENY_FEEDBACK = (
    "eidos exec 以非交互方式运行，没有人可以审批，这个请求已被拒绝。"
    "请在当前权限内换一种做法；如果无法完成，说明原因后结束。"
)
FAIL_FEEDBACK = "eidos exec 按 --on-approval fail 在第一次需要审批时停止。"
_DURATION = re.compile(r"(\d+(?:\.\d+)?)(ms|s|m|h)?")


def parse_duration(text: str) -> float:
    """``90``, ``90s``, ``30m``, ``1h30m`` → seconds."""
    position = 0
    total = 0.0
    value = text.strip().lower()
    if not value:
        raise argparse.ArgumentTypeError("时长不能为空")
    while position < len(value):
        match = _DURATION.match(value, position)
        if match is None or match.end() == position:
            raise argparse.ArgumentTypeError(f"无效的时长：{text}")
        amount = float(match.group(1))
        unit = match.group(2) or "s"
        total += amount * {"ms": 0.001, "s": 1, "m": 60, "h": 3600}[unit]
        position = match.end()
    if total <= 0:
        raise argparse.ArgumentTypeError("时长必须大于 0")
    return total


def read_prompt(value: str | None, stdin: TextIO) -> str:
    if value == "-" or (value is None and not stdin.isatty()):
        prompt = stdin.read()
    elif value is None:
        raise CliError("缺少任务描述。用法：eidos exec \"任务\"，或通过 stdin 传入（eidos exec -）。", ExitCode.USAGE)
    else:
        prompt = value
    prompt = prompt.strip()
    if not prompt:
        raise CliError("任务描述为空。", ExitCode.USAGE)
    if len(prompt) > MAX_PROMPT_CHARACTERS:
        raise CliError(f"任务描述超过 {MAX_PROMPT_CHARACTERS} 个字符。", ExitCode.USAGE)
    return prompt


class OutputClosed(Exception):
    """stdout was closed by the reader (for example ``eidos exec … | head -1``)."""


class Emitter:
    """Renders exec events. Subclasses write text, one JSON result or JSON lines."""

    def __init__(self, stdout: TextIO, stderr: TextIO) -> None:
        self.stdout = stdout
        self.stderr = stderr
        self.closed = False

    def write_stdout(self, text: str) -> None:
        if self.closed:
            return
        try:
            self.stdout.write(text)
            self.stdout.flush()
        except (BrokenPipeError, ValueError) as error:
            self.closed = True
            raise OutputClosed() from error

    def note(self, text: str) -> None:
        try:
            self.stderr.write(text.rstrip("\n") + "\n")
            self.stderr.flush()
        except (BrokenPipeError, ValueError):
            pass

    def event(self, payload: dict[str, object]) -> None:  # noqa: B027 - optional hook
        pass

    def item_completed(self, item: dict[str, object]) -> None:
        pass

    def item_started(self, item: dict[str, object]) -> None:
        pass

    def finish(self, result: dict[str, object]) -> None:
        raise NotImplementedError

    def fail(self, message: str, code: int) -> None:
        """No Run could start: say why, in this format."""
        self.note(f"eidos exec：{message}")


class TextEmitter(Emitter):
    """Progress on stderr; only the last answer on stdout."""

    def __init__(self, stdout: TextIO, stderr: TextIO) -> None:
        super().__init__(stdout, stderr)
        self._pending_answer: str | None = None

    def _flush_progress_answer(self) -> None:
        if self._pending_answer:
            self.note(self._pending_answer)
        self._pending_answer = None

    def item_started(self, item: dict[str, object]) -> None:
        kind = item.get("kind")
        if kind in {"command_execution", "file_change", "tool_call"}:
            self._flush_progress_answer()
        if kind == "command_execution":
            self.note(describe_item({**item, "status": "in_progress"}))

    def item_completed(self, item: dict[str, object]) -> None:
        kind = item.get("kind")
        if kind == "assistant_message":
            content = item.get("content")
            if isinstance(content, str) and content.strip():
                self._flush_progress_answer()
                self._pending_answer = content
        elif kind == "command_execution":
            if item.get("status") != "completed" or "退出码" in describe_item(item):
                self.note("  " + describe_item(item))
        elif kind in {"file_change", "tool_call"}:
            self.note(describe_item(item))

    def finish(self, result: dict[str, object]) -> None:
        self._pending_answer = None
        message = result.get("finalMessage")
        if isinstance(message, str) and message:
            self.write_stdout(message.rstrip("\n") + "\n")
        if result.get("exitCode") != ExitCode.OK:
            detail = result.get("errorCode") or result.get("stopReason") or ""
            self.note(f"eidos exec：{result.get('status')}" + (f"（{detail}）" if detail else ""))
        if result.get("uncertainEffects"):
            self.note("eidos exec：部分操作的结果不确定，请检查工作区改动。")
        key = result.get("sessionKey")
        if key:
            self.note(f"会话：{key}（eidos exec resume {key} 继续）")


class JsonEmitter(Emitter):
    def finish(self, result: dict[str, object]) -> None:
        self.write_stdout(json.dumps(result, ensure_ascii=False) + "\n")

    def fail(self, message: str, code: int) -> None:
        super().fail(message, code)
        try:
            self.finish({"status": "error", "exitCode": code, "error": message})
        except OutputClosed:
            pass


class StreamJsonEmitter(JsonEmitter):
    def event(self, payload: dict[str, object]) -> None:
        self.write_stdout(json.dumps(payload, ensure_ascii=False) + "\n")

    def finish(self, result: dict[str, object]) -> None:
        self.event({"type": "result", **result})


def make_emitter(output_format: str, stdout: TextIO, stderr: TextIO) -> Emitter:
    return {"text": TextEmitter, "json": JsonEmitter, "stream-json": StreamJsonEmitter}[output_format](stdout, stderr)


class ExecController:
    def __init__(
        self,
        host: SessionHost,
        emitter: Emitter,
        *,
        on_approval: str = "deny",
        on_input: str = "skip",
        timeout: float | None = None,
        work_mode: str = "execute",
        output_file: Path | None = None,
        max_turns: int | None = None,
        transcript_file: Path | None = None,
    ) -> None:
        self.host = host
        self.emitter = emitter
        self.on_approval = on_approval
        self.on_input = on_input
        self.timeout = timeout
        self.work_mode = work_mode
        self.output_file = output_file
        self.max_turns = max_turns
        self.transcript_file = transcript_file
        self.pending_question = ""
        self.cancel_reason: str | None = None
        self.signals: list[int] = []
        self.denied_approvals = 0
        self.forced = False
        self.runtime_died = False
        self._cancel_deadline: float | None = None
        self._run: RunState | None = None

    # ----- signals -----

    def on_signal(self, number: int, _frame: object = None) -> None:
        self.signals.append(number)
        connection = self.host.connection
        if connection is not None:
            # A handler must not take the queue lock the interrupted thread may hold.
            threading.Thread(target=connection.post, args=(Wakeup("signal", number),), daemon=True).start()

    def _signal_exit_code(self) -> ExitCode:
        return ExitCode.SIGTERM if self.signals and self.signals[-1] == signal.SIGTERM else ExitCode.SIGINT

    # ----- main flow -----

    def run(self, prompt: str) -> int:
        started = time.monotonic()
        try:
            self.host.open()
        except CliError as error:
            self.host.close(force=True)
            self.emitter.fail(str(error), int(error.code))
            return int(error.code)
        try:
            self._emit({
                "type": "session.started", "schema": SCHEMA, "sessionKey": self._session_key(),
                "sessionId": self.host.session_id, "workspace": str(self.host.workspace), "model": self.host.model_id,
                "runtimeVersion": self.host.runtime_version, "resumed": self.host.resumed,
            })
            if self.signals:
                self.host.close()
                return int(self._signal_exit_code())
            try:
                self._run = self.host.start_run(prompt, work_mode=self.work_mode)
            except CliError as error:
                self.host.close()
                self.emitter.fail(str(error), int(error.code))
                return int(error.code)
            self._emit({"type": "run.started", "runId": self._run.id})
            self._loop()
        except OutputClosed:
            self._request_cancel("pipe")
            self._drain_after_pipe()
        return self._finish(started)

    def _emit(self, payload: dict[str, object]) -> None:
        self.emitter.event(payload)

    def _session_key(self) -> str:
        """Ephemeral sessions are deleted on exit, so they have no key to resume."""
        directory = self.host.directory
        return directory.key if directory is not None and not directory.ephemeral else ""

    def _request_cancel(self, reason: str) -> None:
        if self.cancel_reason is not None:
            return
        self.cancel_reason = reason
        self._cancel_deadline = time.monotonic() + CANCEL_GRACE_SECONDS
        if self._run is not None:
            self.host.cancel(self._run.id)

    def _drain_after_pipe(self) -> None:
        # Nobody reads stdout anymore; wait for the cancellation without emitting.
        assert self._run is not None
        while not self._run.terminal:
            event = self.host.next_event(max(0.0, (self._cancel_deadline or 0) - time.monotonic()))
            if event is None:
                self.forced = True
                return
            if isinstance(event, RuntimeExited):
                self.runtime_died = True
                return
            if isinstance(event, ServerRequest):
                self.host.approve(event.request_id, False, FAIL_FEEDBACK)

    def _loop(self) -> None:
        assert self._run is not None
        run_deadline = time.monotonic() + self.timeout if self.timeout else None
        while True:
            now = time.monotonic()
            waits = [deadline - now for deadline in (run_deadline if self.cancel_reason is None else None,
                                                    self._cancel_deadline) if deadline is not None]
            event = self.host.next_event(max(0.0, min(waits)) if waits else None)
            if event is None:
                if self._cancel_deadline is not None and time.monotonic() >= self._cancel_deadline:
                    self.forced = True
                    return
                if run_deadline is not None and time.monotonic() >= run_deadline:
                    self.emitter.note(f"eidos exec：超过 --timeout（{self.timeout:g} 秒），正在取消。")
                    self._request_cancel("timeout")
                continue
            if isinstance(event, Wakeup):
                if event.reason == "signal":
                    if len(self.signals) >= 2 or self.cancel_reason in {"sigint", "sigterm"}:
                        self.emitter.note("eidos exec：再次收到中断信号，强制结束 Runtime。")
                        self.forced = True
                        return
                    self.emitter.note("eidos exec：正在取消（再按一次 Ctrl-C 强制结束）。")
                    self._request_cancel("sigterm" if event.payload == signal.SIGTERM else "sigint")
                continue
            if isinstance(event, RuntimeExited):
                self.runtime_died = not self._run.terminal
                return
            if isinstance(event, ServerRequest):
                self._handle_approval(event)
                continue
            if isinstance(event, InputNeeded):
                self._handle_input(event.request)
                continue
            if isinstance(event, Notification):
                if self._handle_notification(event):
                    return

    def _handle_notification(self, event: Notification) -> bool:
        params = event.params
        run_id = params.get("runId")
        if isinstance(run_id, str) and self._run is not None and run_id != self._run.id:
            return False
        item = params.get("item")
        if event.method == "item/started" and isinstance(item, dict):
            if item.get("kind") != "user_message":
                self.emitter.item_started(item)
                self._emit({"type": "item.started", "item": project_item(item)})
        elif event.method == "item/delta":
            self._emit({"type": "item.delta", "itemId": params.get("itemId"), "delta": params.get("delta", "")})
        elif event.method == "item/completed" and isinstance(item, dict):
            if item.get("kind") != "user_message":
                self.emitter.item_completed(item)
                self._emit({"type": "item.completed", "item": project_item(item)})
        elif event.method == "approval/resolved" or event.method == "approval/canceled":
            pass
        elif event.method in {"run/started", "run/updated"} and self.max_turns is not None:
            run = params.get("run")
            steps = run.get("modelStepCount") if isinstance(run, dict) else None
            if (isinstance(steps, int) and steps > self.max_turns and self._run is not None
                    and run.get("id") == self._run.id and self.cancel_reason is None):
                self.emitter.note(f"eidos exec：模型调用超过 --max-turns（{self.max_turns}），正在取消。")
                self._request_cancel("turns")
        elif event.method == "run/completed" and self._run is not None:
            run = params.get("run")
            if isinstance(run, dict) and run.get("id") == self._run.id:
                self._emit({
                    "type": "run.completed", "runId": self._run.id, "status": run.get("status"),
                    **{key: run[key] for key in ("errorCode", "stopReason") if run.get(key)},
                    "sideEffectsMayExist": bool(run.get("sideEffectsMayExist")),
                    "reconciliationRequired": bool(run.get("reconciliationRequired")),
                })
                return True
        return False

    def _handle_approval(self, event: ServerRequest) -> None:
        params = event.params
        self._emit({"type": "approval.requested", **project_approval(event.request_id, params)})
        self.denied_approvals += 1
        if self.on_approval == "fail":
            self.host.approve(event.request_id, False, FAIL_FEEDBACK)
            self.emitter.note("eidos exec：需要审批，按 --on-approval fail 停止：" + " / ".join(describe_approval(params)))
            self._emit({"type": "approval.resolved", "approvalId": event.request_id, "decision": "reject", "by": "policy"})
            self._request_cancel("approval")
            return
        self.host.approve(event.request_id, False, DENY_FEEDBACK)
        self.emitter.note("审批已拒绝（非交互）：" + " / ".join(describe_approval(params)))
        self._emit({"type": "approval.resolved", "approvalId": event.request_id, "decision": "reject", "by": "policy"})

    def _handle_input(self, request: dict[str, object]) -> None:
        request_id = str(request.get("id"))
        questions = project_questions(request)
        self._emit({"type": "input.requested", "requestId": request_id, "questions": questions})
        if self.on_input == "fail":
            lines = []
            for question in questions:
                options = "、".join(str(option.get("label")) for option in question.get("options", []))  # type: ignore[union-attr]
                lines.append(f"{question.get('question')}" + (f"（{options}）" if options else ""))
                self.emitter.note(f"需要回答：{lines[-1]}")
            # The question is what the Run delivered: it becomes the last message.
            self.pending_question = "\n".join(lines)
            self._request_cancel("input")
            return
        try:
            self.host.answer_input(request_id, {"status": "skipped"})
        except CliError as error:
            self.emitter.note(f"eidos exec：无法跳过提问：{error}")
            return
        self.emitter.note("模型提出的问题已跳过（非交互），由模型自行判断。")
        self._emit({"type": "input.resolved", "requestId": request_id, "status": "skipped"})

    # ----- result -----

    def _exit_code(self, state: RunState | None) -> ExitCode:
        if self.forced:
            return self._signal_exit_code() if self.signals else ExitCode.UNCERTAIN
        if self.runtime_died:
            return ExitCode.UNCERTAIN
        reason_codes = {
            "sigint": ExitCode.SIGINT, "sigterm": ExitCode.SIGTERM, "approval": ExitCode.APPROVAL_BLOCKED,
            "input": ExitCode.INPUT_REQUIRED, "timeout": ExitCode.LIMIT_REACHED, "pipe": ExitCode.FAILED,
            "turns": ExitCode.LIMIT_REACHED,
        }
        if self.cancel_reason in reason_codes and (state is None or state.status != "succeeded"):
            return reason_codes[self.cancel_reason]
        if state is None:
            return ExitCode.FAILED
        run = state.run
        if state.status == "succeeded":
            return ExitCode.OK
        if state.status == "stopped":
            return ExitCode.LIMIT_REACHED
        if run.get("reconciliationRequired") or run.get("sideEffectsMayExist"):
            return ExitCode.UNCERTAIN
        return ExitCode.FAILED

    def _finish(self, started: float) -> int:
        state = self._run
        usage = None
        if state is not None and not self.forced and not self.runtime_died:
            usage = self.host.context_usage(state.id)
            if self.transcript_file is not None:
                self._write_transcript(state.id)
        code = self._exit_code(state)
        graceful = self.host.close(force=self.forced or self.runtime_died)
        run = state.run if state is not None else {}
        uncertain = bool(
            self.forced or self.runtime_died or run.get("reconciliationRequired")
            or (state is not None and state.status != "succeeded" and run.get("sideEffectsMayExist"))
            or (not graceful and state is not None and not state.terminal)
        )
        result: dict[str, object] = {
            "status": state.status if state is not None and state.terminal else ("interrupted" if state else "failed"),
            "exitCode": int(code),
            "sessionKey": self._session_key(),
            "sessionId": self.host.session_id,
            "runId": state.id if state else None,
            "finalMessage": (self.pending_question or state.final_message) if state else "",
            "changedFiles": list(state.changed_files) if state else [],
            "deniedApprovals": self.denied_approvals,
            "uncertainEffects": uncertain,
            "durationMs": int((time.monotonic() - started) * 1000),
        }
        for key in ("errorCode", "stopReason"):
            if run.get(key):
                result[key] = run[key]
        if self.cancel_reason:
            result["cancelReason"] = self.cancel_reason
        if usage:
            result["usage"] = {key: usage[key] for key in ("activeTokens", "contextWindowTokens", "percentUsed")
                               if key in usage}
        if self.output_file is not None:
            try:
                self.output_file.write_text(str(result["finalMessage"]), encoding="utf-8")
            except OSError as error:
                self.emitter.note(f"eidos exec：无法写入 {self.output_file}：{error}")
        try:
            self.emitter.finish(result)
        except OutputClosed:
            pass
        return int(code)


    def _write_transcript(self, run_id: str) -> None:
        try:
            exported = self.host.export_run(run_id)
            temporary = self.transcript_file.with_name(self.transcript_file.name + ".tmp")
            temporary.write_text(json.dumps({"schema": SCHEMA, **exported}, ensure_ascii=False), encoding="utf-8")
            temporary.replace(self.transcript_file)
        except (CliError, OSError) as error:
            self.emitter.note(f"eidos exec：无法导出 transcript：{error}")


def install_signal_handlers(handler: Callable[[int, object], None]) -> Callable[[], None]:
    previous = {number: signal.getsignal(number) for number in (signal.SIGINT, signal.SIGTERM)}
    for number in previous:
        signal.signal(number, handler)

    def restore() -> None:
        for number, value in previous.items():
            signal.signal(number, value)

    return restore


def silence_closed_stdout() -> None:
    """Stop Python from reporting a broken pipe when it flushes stdout at exit."""
    try:
        descriptor = os.open(os.devnull, os.O_WRONLY)
        os.dup2(descriptor, sys.stdout.fileno())
        os.close(descriptor)
    except (OSError, ValueError):
        pass


def run_exec(arguments: argparse.Namespace, *, resume: bool = False) -> int:
    try:
        prompt = read_prompt(arguments.prompt, sys.stdin)
    except CliError as error:
        sys.stderr.write(f"eidos exec：{error}\n")
        return int(error.code)
    if arguments.approval == "full-access" and not arguments.dangerously_full_access:
        sys.stderr.write("eidos exec：--approval full-access 需要同时加 --dangerously-full-access。\n")
        return int(ExitCode.USAGE)
    options = HostOptions(
        workspace=Path(arguments.cd).expanduser().resolve(),
        model=arguments.model,
        api_key_env=arguments.api_key_env,
        reasoning=arguments.reasoning,
        approval=arguments.approval,
        allow_no_shell=arguments.allow_no_shell,
        ephemeral=arguments.ephemeral and not resume,
        resume=getattr(arguments, "session", None) if resume else None,
        resume_last=bool(getattr(arguments, "last", False)) if resume else False,
        model_config=Path(arguments.model_config).expanduser() if arguments.model_config else None,
        mcp_config=Path(arguments.mcp_config).expanduser() if arguments.mcp_config else None,
        allowed_tools=tuple(arguments.allowed_tools) if arguments.allowed_tools else None,
        unattended=True,
    )
    emitter = make_emitter(arguments.output_format, sys.stdout, sys.stderr)
    controller = ExecController(
        SessionHost(options),
        emitter,
        on_approval=arguments.on_approval,
        on_input=arguments.on_input,
        timeout=arguments.timeout,
        work_mode="plan" if arguments.plan else "execute",
        output_file=Path(arguments.output_last_message).expanduser() if arguments.output_last_message else None,
        max_turns=arguments.max_turns,
        transcript_file=Path(arguments.transcript).expanduser() if arguments.transcript else None,
    )
    restore = install_signal_handlers(controller.on_signal)
    try:
        code = controller.run(prompt)
    finally:
        restore()
    if emitter.closed:
        silence_closed_stdout()
    return code
