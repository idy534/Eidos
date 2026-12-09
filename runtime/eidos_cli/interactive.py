"""Interactive terminal: ``eidos [PROMPT]`` and ``eidos resume``.

The prompt runs on the main thread inside ``patch_stdout``; a pump thread
consumes Runtime events and prints them above the prompt. The one input line
also answers approvals and questions while one is pending, so the user never
has to leave the prompt.
"""
from __future__ import annotations

import argparse
from collections.abc import Callable
from dataclasses import dataclass, field
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading
import time

from prompt_toolkit.completion import Completer, Completion

from eidos_cli.errors import CliError, ExitCode
from eidos_cli.events import describe_approval, describe_item, item_diff, project_questions
from eidos_cli.host import APPROVAL_MODES, HostOptions, InputNeeded, SessionHost
from eidos_cli.paths import cli_root
from eidos_cli.rpc import Notification, RuntimeExited, ServerRequest, Wakeup


DOUBLE_INTERRUPT_SECONDS = 1.5
EXIT_CANCEL_GRACE_SECONDS = 8.0
DIFF_PREVIEW_LINES = 40
SLASH_COMMANDS = {
    "/help": "列出命令",
    "/model": "查看或切换模型：/model [ID]",
    "/approval": "查看或切换审批模式：/approval [manual|auto-review|full-access]",
    "/plan": "下一条消息以 Plan 模式运行",
    "/compact": "压缩当前会话的上下文",
    "/status": "会话、模型与上下文占用",
    "/diff": "工作区的 Git 改动摘要",
    "/cancel": "取消正在运行的任务",
    "/new": "在当前目录开始新会话",
    "/exit": "退出",
}
_APPROVE_WORDS = {"y", "yes", "是", "批准", "同意", "允许", "ok"}
_REJECT_WORDS = ("no", "n", "否", "拒绝", "不")


def parse_approval_answer(text: str) -> tuple[bool, str | None] | None:
    """``y`` approves; ``n [理由]`` rejects with optional feedback; anything else is unclear."""
    value = text.strip()
    if value.casefold() in _APPROVE_WORDS:
        return True, None
    folded = value.casefold()
    for word in _REJECT_WORDS:
        if folded == word:
            return False, None
        if folded.startswith(word) and len(value) > len(word) and value[len(word)] in " ：:，,":
            feedback = value[len(word):].lstrip(" ：:，,").strip()
            return False, feedback or None
    return None


def parse_question_answer(question: dict[str, object], text: str) -> dict[str, object] | None:
    """Turn one typed line into an ``InputAnswer``; None asks the user again."""
    question_id = str(question.get("id"))
    options = [option for option in question.get("options", []) if isinstance(option, dict)]  # type: ignore[union-attr]
    value = text.strip()
    kind = question.get("type", "single_select")
    if kind == "text" or not options:
        return {"questionId": question_id, "optionIds": [], "text": value} if value else None
    if not value:
        recommended = question.get("recommendedOptionId")
        return {"questionId": question_id, "optionIds": [recommended], "text": ""} if isinstance(recommended, str) else None
    tokens = [token for token in value.replace("，", ",").replace(",", " ").split() if token]
    chosen: list[str] = []
    for token in tokens:
        if token.isdigit() and 1 <= int(token) <= len(options):
            chosen.append(str(options[int(token) - 1].get("id")))
            continue
        match = next((option for option in options
                      if str(option.get("id")).casefold() == token.casefold()
                      or str(option.get("label")).casefold() == value.casefold()), None)
        if match is None:
            chosen = []
            break
        chosen.append(str(match.get("id")))
    chosen = list(dict.fromkeys(chosen))
    if chosen and (kind == "multi_select" or len(chosen) == 1):
        return {"questionId": question_id, "optionIds": chosen, "text": ""}
    # Not an option: a custom answer typed by the user.
    return {"questionId": question_id, "optionIds": [], "text": value}


@dataclass
class PendingInput:
    request_id: str
    questions: list[dict[str, object]]
    answers: list[dict[str, object]] = field(default_factory=list)

    @property
    def current(self) -> dict[str, object] | None:
        return self.questions[len(self.answers)] if len(self.answers) < len(self.questions) else None


class InteractiveSession:
    def __init__(self, host: SessionHost, *, allow_full_access: bool) -> None:
        self.host = host
        self.allow_full_access = allow_full_access
        self.console = None  # rich Console, created inside patch_stdout
        self.prompt_session = None
        self.pending_approval: ServerRequest | None = None
        self.pending_input: PendingInput | None = None
        self.next_work_mode = "execute"
        self.status = "空闲"
        self.preview = ""
        self.context_percent: float | None = None
        self.last_run_id: str | None = None
        self.exit_requested = False
        self.runtime_gone = False
        self._last_interrupt = 0.0
        self._lock = threading.RLock()
        self._run_finished = threading.Event()
        self._pump: threading.Thread | None = None
        self._stop_pump = threading.Event()

    # ----- output -----

    def print(self, renderable: object = "", *, style: str | None = None) -> None:
        console = self.console
        if console is None:
            sys.stdout.write(f"{renderable}\n")
            return
        with self._lock:
            console.print(renderable, style=style, highlight=False, soft_wrap=False)

    def _invalidate(self) -> None:
        session = self.prompt_session
        app = getattr(session, "app", None)
        if app is not None and app.is_running:
            app.invalidate()

    def _render_markdown(self, text: str) -> None:
        from rich.markdown import Markdown

        self.print(Markdown(text))
        self.print()

    def _render_diff(self, diff: str) -> None:
        from rich.syntax import Syntax

        lines = [line for line in diff.splitlines() if not line.startswith("\\ Eidos ")]
        clipped = lines[:DIFF_PREVIEW_LINES]
        if len(lines) > DIFF_PREVIEW_LINES:
            clipped.append(f"… 另有 {len(lines) - DIFF_PREVIEW_LINES} 行")
        self.print(Syntax("\n".join(clipped), "diff", theme="ansi_dark", background_color="default"))

    # ----- prompt pieces -----

    def prompt_message(self) -> str:
        if self.pending_approval is not None:
            return "批准？[y/n] › "
        if self.pending_input is not None:
            return "回答 › "
        return "› " if self.next_work_mode == "execute" else "plan › "

    def toolbar(self) -> str:
        if self.pending_approval is not None:
            return " y 批准 · n [理由] 拒绝 · Ctrl-C 取消任务"
        pending = self.pending_input
        if pending is not None and pending.current is not None:
            return (f" 第 {len(pending.answers) + 1}/{len(pending.questions)} 题 · 输入编号或文字"
                    " · 回车用推荐项 · /skip 跳过全部")
        parts = [self.host.model_id, self.host.approval_mode.replace("_", "-"), self.status]
        if self.context_percent is not None:
            parts.append(f"上下文 {self.context_percent:.0f}%")
        line = " · ".join(part for part in parts if part)
        if self.preview:
            line += f" · {self.preview}"
        return f" {line}   Ctrl-C 取消 · /help"

    # ----- event pump -----

    def start_pump(self) -> None:
        self._pump = threading.Thread(target=self._pump_events, name="eidos-cli-events", daemon=True)
        self._pump.start()

    def stop_pump(self) -> None:
        self._stop_pump.set()
        connection = self.host.connection
        if connection is not None:
            connection.post(Wakeup("stop"))
        if self._pump is not None:
            self._pump.join(5)

    def _pump_events(self) -> None:
        while not self._stop_pump.is_set():
            try:
                event = self.host.next_event(None)
            except CliError:
                break
            if event is None:
                continue
            try:
                self.handle_event(event)
            except Exception as error:  # Rendering must not kill the session.
                self.print(f"显示事件时出错：{error}", style="red")
            self._invalidate()
            if isinstance(event, RuntimeExited):
                break

    def handle_event(self, event: object) -> None:
        if isinstance(event, Wakeup):
            return
        if isinstance(event, RuntimeExited):
            self.runtime_gone = True
            self._run_finished.set()
            if not self._stop_pump.is_set():
                self.print("Runtime 意外退出，会话已结束。用 eidos resume 恢复。", style="bold red")
                tail = list(self.host.connection.stderr_tail)[-5:] if self.host.connection else []
                for line in tail:
                    self.print(line, style="dim")
                self.request_exit()
            return
        if isinstance(event, ServerRequest):
            self._show_approval(event)
            return
        if isinstance(event, InputNeeded):
            self._show_input(event.request)
            return
        if isinstance(event, Notification):
            self._handle_notification(event)

    def _handle_notification(self, event: Notification) -> None:
        params = event.params
        item = params.get("item")
        method = event.method
        if method == "item/started" and isinstance(item, dict):
            if item.get("kind") == "command_execution":
                self.print(describe_item({**item, "status": "in_progress"}), style="dim")
            elif item.get("kind") == "assistant_message":
                self.preview = "回答中…"
        elif method == "item/delta":
            delta = params.get("delta")
            if isinstance(delta, str):
                tail = (self.preview.removeprefix("回答中…") + delta).replace("\n", " ")
                self.preview = "回答中… " + tail[-40:].strip()
        elif method == "item/completed" and isinstance(item, dict):
            self._show_item(item)
        elif method in {"run/started", "run/updated"} and isinstance(params.get("run"), dict):
            run = params["run"]
            self.last_run_id = str(run.get("id"))
            self.status = {
                "running": "运行中", "waiting_approval": "等待审批", "waiting_input": "等待回答",
                "waiting_agents": "等待子任务", "finalizing": "收尾中", "queued": "排队中",
            }.get(str(run.get("status")), str(run.get("status")))
        elif method == "run/completed" and isinstance(params.get("run"), dict):
            self._show_run_completed(params["run"])
        elif method == "context/compacted":
            self.print("上下文已压缩。", style="dim")
        elif method == "model/retryUpdated":
            activity = params.get("activity")
            if isinstance(activity, dict) and activity.get("status") == "waiting":
                self.status = "模型重试中"
        elif method in {"approval/resolved", "approval/canceled"}:
            with self._lock:
                if self.pending_approval is not None and method == "approval/canceled":
                    self.pending_approval = None
                    self.print("审批已撤销。", style="dim")

    def _show_item(self, item: dict[str, object]) -> None:
        kind = item.get("kind")
        status = item.get("status")
        if kind == "user_message":
            return
        if kind == "assistant_message":
            self.preview = ""
            content = item.get("content")
            if isinstance(content, str) and content.strip():
                self._render_markdown(content)
            return
        line = describe_item(item)
        if kind == "command_execution":
            if status != "completed" or "退出码" in line:
                self.print("  " + line, style="red")
            return
        failed = status in {"failed", "declined", "canceled"}
        self.print(line, style="red" if failed else ("yellow" if kind == "file_change" else "cyan"))
        if kind == "file_change" and not failed:
            diff = item_diff(item)
            if diff:
                self._render_diff(diff)

    def _show_run_completed(self, run: dict[str, object]) -> None:
        status = str(run.get("status"))
        self.status = "空闲"
        self.preview = ""
        with self._lock:
            self.pending_approval = None
            self.pending_input = None
        if status != "succeeded":
            detail = run.get("errorCode") or run.get("stopReason") or ""
            label = {"canceled": "已取消", "failed": "失败", "stopped": "已停止", "interrupted": "已中断"}.get(status, status)
            self.print(f"— {label}" + (f"（{detail}）" if detail else ""), style="yellow")
            if run.get("reconciliationRequired") or run.get("sideEffectsMayExist"):
                self.print("  部分操作的结果不确定，请检查工作区改动（/diff）。", style="yellow")
        run_id = run.get("id")
        if isinstance(run_id, str):
            self.last_run_id = run_id
            usage = self.host.context_usage(run_id)
            if usage and isinstance(usage.get("percentUsed"), (int, float)):
                percent = float(usage["percentUsed"])
                self.context_percent = percent * 100 if percent <= 1 else percent
        if self.host.active_run_id is None:
            self._run_finished.set()

    def _show_approval(self, request: ServerRequest) -> None:
        from rich.panel import Panel

        params = request.params
        lines = describe_approval(params)
        body = "\n".join(lines[1:]) if len(lines) > 1 else ""
        self.print(Panel(body or lines[0], title=f"需要审批：{lines[0]}", title_align="left", border_style="magenta"))
        diff = params.get("diff")
        if isinstance(diff, str) and diff:
            self._render_diff(diff)
        with self._lock:
            if self.pending_approval is not None:
                # One question at a time: an older request is declined rather than left hanging.
                self.host.approve(self.pending_approval.request_id, False, "用户还没有回答上一个审批。")
            self.pending_approval = request

    def _show_input(self, request: dict[str, object]) -> None:
        questions = project_questions(request)
        if not questions:
            return
        with self._lock:
            self.pending_input = PendingInput(str(request.get("id")), questions)
        self._print_question(questions[0], 1, len(questions))

    def _print_question(self, question: dict[str, object], number: int, total: int) -> None:
        self.print(f"问题 {number}/{total}：{question.get('question')}", style="bold magenta")
        recommended = question.get("recommendedOptionId")
        for index, option in enumerate(question.get("options", []), start=1):  # type: ignore[arg-type]
            marker = "（推荐）" if option.get("id") == recommended else ""
            self.print(f"  {index}. {option.get('label')}{marker}")

    # ----- user input -----

    def submit(self, raw: str) -> None:
        text = raw.strip()
        if self.pending_approval is not None:
            self._answer_approval(text)
            return
        if self.pending_input is not None:
            self._answer_question(text)
            return
        if not text:
            return
        if text.startswith("/"):
            self.run_command(text)
            return
        if self.host.active_run_id is not None:
            try:
                folded = self.host.steer(text)
            except CliError as error:
                self.print(str(error), style="red")
                return
            self.print("已补充给当前任务。" if folded else "当前任务结束后运行。", style="dim")
            return
        try:
            self._run_finished.clear()
            run = self.host.start_run(text, work_mode=self.next_work_mode)
        except CliError as error:
            self.print(str(error), style="red")
            return
        self.last_run_id = run.id
        self.status = "运行中"
        self.next_work_mode = "execute"

    def _answer_approval(self, text: str) -> None:
        parsed = parse_approval_answer(text)
        if parsed is None:
            self.print("请输入 y 批准，或 n [理由] 拒绝。", style="yellow")
            return
        with self._lock:
            request, self.pending_approval = self.pending_approval, None
        if request is None:
            return
        approved, feedback = parsed
        self.host.approve(request.request_id, approved, feedback)
        self.print("已批准。" if approved else "已拒绝。", style="green" if approved else "yellow")

    def _answer_question(self, text: str) -> None:
        pending = self.pending_input
        if pending is None:
            return
        if text == "/skip":
            self._send_input(pending, {"status": "skipped"})
            self.print("已跳过提问。", style="dim")
            return
        question = pending.current
        if question is None:
            return
        answer = parse_question_answer(question, text)
        if answer is None:
            self.print("请输入选项编号或文字回答。", style="yellow")
            return
        pending.answers.append(answer)
        following = pending.current
        if following is not None:
            self._print_question(following, len(pending.answers) + 1, len(pending.questions))
            return
        self._send_input(pending, {"status": "answered", "answers": pending.answers})

    def _send_input(self, pending: PendingInput, response: dict[str, object]) -> None:
        with self._lock:
            self.pending_input = None
        try:
            self.host.answer_input(pending.request_id, response)
        except CliError as error:
            self.print(str(error), style="red")

    def on_interrupt(self) -> None:
        if self.host.active_run_id is not None:
            self.print("正在取消当前任务…", style="yellow")
            threading.Thread(target=self.host.cancel, daemon=True).start()
            self._last_interrupt = 0.0
            return
        now = time.monotonic()
        if now - self._last_interrupt < DOUBLE_INTERRUPT_SECONDS:
            self.request_exit()
            return
        self._last_interrupt = now
        self.print("再按一次 Ctrl-C 退出（或 Ctrl-D）。", style="dim")

    def request_exit(self) -> None:
        self.exit_requested = True
        session = self.prompt_session
        app = getattr(session, "app", None)
        if app is not None and app.is_running and app.loop is not None:
            app.loop.call_soon_threadsafe(lambda: app.exit(exception=EOFError()) if app.is_running else None)

    # ----- slash commands -----

    def run_command(self, text: str) -> None:
        name, _, argument = text.partition(" ")
        argument = argument.strip()
        handlers: dict[str, Callable[[str], None]] = {
            "/help": self._command_help, "/model": self._command_model, "/approval": self._command_approval,
            "/plan": self._command_plan, "/compact": self._command_compact, "/status": self._command_status,
            "/diff": self._command_diff, "/cancel": lambda _argument: self.on_interrupt(),
            "/exit": lambda _argument: self.request_exit(), "/quit": lambda _argument: self.request_exit(),
            "/new": self._command_new,
        }
        handler = handlers.get(name)
        if handler is None:
            self.print(f"未知命令：{name}。输入 /help 查看命令。", style="yellow")
            return
        try:
            handler(argument)
        except CliError as error:
            self.print(str(error), style="red")

    def _command_help(self, _argument: str) -> None:
        for name, description in SLASH_COMMANDS.items():
            self.print(f"  {name:<10} {description}")
        self.print("  @路径      在消息中引用文件；Esc Enter 换行；Ctrl-C 取消任务；Ctrl-D 退出", style="dim")

    def _command_model(self, argument: str) -> None:
        if not argument:
            listed = self.host.request("model/list", {})
            for entry in listed.get("models", []) if isinstance(listed.get("models"), list) else []:
                if isinstance(entry, dict):
                    marker = "*" if entry.get("id") == self.host.model_id else " "
                    self.print(f" {marker} {entry.get('id')}  {entry.get('name')}")
            self.print(f"当前：{self.host.model_id}", style="dim")
            return
        model_id, known = self.host.select_model(argument)
        self.print(f"之后的任务使用 {model_id}。" + ("" if known else "（未在已配置模型中找到，由 Runtime 校验）"),
                   style="green" if known else "yellow")

    def _command_approval(self, argument: str) -> None:
        if not argument:
            self.print(f"当前审批模式：{self.host.approval_mode.replace('_', '-')}")
            return
        if argument not in APPROVAL_MODES:
            raise CliError("审批模式只能是 manual、auto-review 或 full-access。", ExitCode.USAGE)
        if argument == "full-access" and not self.allow_full_access:
            raise CliError("切换到 full-access 需要以 --dangerously-full-access 启动 eidos。", ExitCode.USAGE)
        self.host.approval_mode = APPROVAL_MODES[argument]
        self.print(f"之后的任务使用 {argument} 审批模式。", style="green")

    def _command_plan(self, _argument: str) -> None:
        self.next_work_mode = "plan" if self.next_work_mode == "execute" else "execute"
        self.print("下一条消息以 Plan 模式运行。" if self.next_work_mode == "plan" else "已取消 Plan 模式。", style="dim")

    def _command_compact(self, _argument: str) -> None:
        if self.last_run_id is None:
            self.print("还没有可压缩的内容。", style="dim")
            return
        self.host.request("context/compact", {"runId": self.last_run_id}, timeout=300.0)
        self.print("已请求压缩上下文。", style="dim")

    def _command_status(self, _argument: str) -> None:
        directory = self.host.directory
        rows = [
            ("会话", directory.key if directory else "-"), ("目录", str(self.host.workspace)),
            ("模型", self.host.model_id), ("审批", self.host.approval_mode.replace("_", "-")),
            ("Runtime", self.host.runtime_version), ("状态", self.status),
        ]
        if self.context_percent is not None:
            rows.append(("上下文", f"{self.context_percent:.0f}%"))
        if self.host.title:
            rows.append(("标题", self.host.title))
        for label, value in rows:
            self.print(f"  {label:<8}{value}")

    def _command_diff(self, _argument: str) -> None:
        workspace = str(self.host.workspace)
        try:
            status = subprocess.run(["git", "-C", workspace, "status", "--short"], capture_output=True, text=True, timeout=20)
            stat = subprocess.run(["git", "-C", workspace, "diff", "--stat"], capture_output=True, text=True, timeout=20)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise CliError(f"无法运行 git：{error}") from error
        if status.returncode != 0:
            self.print("当前目录不是 Git 仓库。", style="dim")
            return
        output = (stat.stdout.strip() + "\n" + status.stdout.strip()).strip()
        self.print(output or "没有改动。")

    def _command_new(self, _argument: str) -> None:
        if self.host.active_run_id is not None:
            raise CliError("请先等待或取消当前任务（Ctrl-C）。", ExitCode.USAGE)
        self.print("正在开始新会话…", style="dim")
        self.stop_pump()
        old = self.host
        options = HostOptions(**{**old.options.__dict__, "resume": None, "resume_last": False, "model": old.model_id})
        old.close()
        host = SessionHost(options, environment=old.environment)
        host.approval_mode = old.approval_mode
        host.open()
        self.host = host
        self._stop_pump = threading.Event()
        self.last_run_id = None
        self.context_percent = None
        self.start_pump()
        self.print(f"新会话 {host.directory.key if host.directory else ''}", style="green")

    # ----- main loop -----

    def run(self, initial_prompt: str | None) -> int:
        from prompt_toolkit import PromptSession
        from prompt_toolkit.history import FileHistory
        from prompt_toolkit.key_binding import KeyBindings
        from prompt_toolkit.patch_stdout import patch_stdout
        from rich.console import Console

        bindings = KeyBindings()

        @bindings.add("escape", "enter")
        def _newline(event) -> None:  # type: ignore[no-untyped-def]
            event.current_buffer.insert_text("\n")

        self.prompt_session = PromptSession(
            history=FileHistory(str(_history_file())),
            completer=InputCompleter(lambda: self.host.workspace),
            complete_while_typing=False,
            key_bindings=bindings,
        )
        with patch_stdout(raw=True):
            self.console = Console(file=sys.stdout, force_terminal=True, width=shutil.get_terminal_size((100, 24)).columns,
                                   highlight=False)
            self.start_pump()
            if initial_prompt:
                self.submit(initial_prompt)
            while not self.exit_requested:
                try:
                    text = self.prompt_session.prompt(self.prompt_message, bottom_toolbar=self.toolbar)
                except KeyboardInterrupt:
                    self.on_interrupt()
                    continue
                except EOFError:
                    break
                self._last_interrupt = 0.0
                try:
                    self.submit(text)
                except KeyboardInterrupt:
                    self.on_interrupt()
            self._wind_down()
        return 0 if not self.runtime_gone else int(ExitCode.UNCERTAIN)

    def _wind_down(self) -> None:
        if self.host.active_run_id is not None and not self.runtime_gone:
            self.print("正在取消当前任务…", style="yellow")
            self._run_finished.clear()
            self.host.cancel()
            if not self._run_finished.wait(EXIT_CANCEL_GRACE_SECONDS):
                self.print("任务没有及时结束；部分操作的结果可能不确定。", style="yellow")
        self.stop_pump()


class InputCompleter(Completer):
    """Completes ``/commands`` and ``@paths`` relative to the session workspace."""

    def __init__(self, workspace: Callable[[], Path]) -> None:
        self._workspace = workspace

    def get_completions(self, document, complete_event):  # type: ignore[no-untyped-def]
        before = document.text_before_cursor
        if before.startswith("/") and " " not in before:
            for name, description in SLASH_COMMANDS.items():
                if name.startswith(before):
                    yield Completion(name, start_position=-len(before), display_meta=description)
            return
        word = before.split()[-1] if before.split() else ""
        if not word.startswith("@"):
            return
        partial = word[1:]
        base = self._workspace()
        directory = (base / partial).parent if "/" in partial else base
        prefix = partial.rsplit("/", 1)[-1]
        try:
            entries = sorted(os.scandir(directory), key=lambda entry: entry.name)
        except OSError:
            return
        shown = 0
        for entry in entries:
            if not entry.name.startswith(prefix) or (entry.name.startswith(".") and not prefix.startswith(".")):
                continue
            relative = os.path.relpath(entry.path, base)
            suffix = "/" if entry.is_dir() else ""
            yield Completion("@" + relative + suffix, start_position=-len(word))
            shown += 1
            if shown >= 50:
                return


def _history_file() -> Path:
    root = cli_root()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = root / "history"
    if not path.exists():
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
    return path


def run_interactive(arguments: argparse.Namespace, *, resume: bool) -> int:
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        sys.stderr.write("eidos：交互模式需要终端。非交互运行请用 eidos exec。\n")
        return int(ExitCode.USAGE)
    options = HostOptions(
        workspace=Path(arguments.cd).expanduser().resolve(),
        model=arguments.model,
        api_key_env=arguments.api_key_env,
        reasoning=arguments.reasoning,
        approval=arguments.approval,
        allow_no_shell=arguments.allow_no_shell,
        resume=getattr(arguments, "session", None) if resume else None,
        resume_last=resume and not getattr(arguments, "session", None),
        model_config=Path(arguments.model_config).expanduser() if arguments.model_config else None,
        mcp_config=Path(arguments.mcp_config).expanduser() if arguments.mcp_config else None,
    )
    host = SessionHost(options)
    sys.stderr.write("正在启动 Eidos Runtime…\n")
    try:
        host.open()
    except CliError as error:
        sys.stderr.write(f"eidos：{error}\n")
        host.close(force=True)
        return int(error.code)
    session = InteractiveSession(host, allow_full_access=arguments.dangerously_full_access)
    key = host.directory.key if host.directory else ""
    header = f"Eidos {host.runtime_version} · {host.workspace} · {host.model_id} · 会话 {key}"
    sys.stdout.write(header + ("（已恢复" + (f"：{host.title}" if host.title else "") + "）" if host.resumed else "") + "\n")
    sys.stdout.write("输入任务开始；/help 查看命令。\n")
    previous = signal.signal(signal.SIGTERM, lambda _number, _frame: session.request_exit())
    try:
        code = session.run(getattr(arguments, "prompt", None))
    finally:
        signal.signal(signal.SIGTERM, previous)
        graceful = session.host.close()
        if not graceful:
            sys.stderr.write("Runtime 没有正常关闭；部分操作的结果可能不确定。\n")
    sys.stdout.write(f"会话已保存：eidos resume {key}\n" if key else "")
    return code
