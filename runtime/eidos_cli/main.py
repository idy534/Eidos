"""Command-line entry: ``eidos [PROMPT]``, ``eidos exec``, ``eidos resume`` and helpers."""
from __future__ import annotations

import argparse
from collections.abc import Sequence
from pathlib import Path
import sys

from eidos_cli.errors import ExitCode
from eidos_cli.exec_command import parse_duration
from eidos_cli.host import REASONING_SELECTIONS, client_version


SUBCOMMANDS = ("exec", "resume", "sessions", "models", "doctor", "help")
USAGE = """\
eidos [选项] [PROMPT]               在当前目录打开交互式会话
eidos resume [KEY | --last]        恢复交互式会话
eidos exec [选项] [PROMPT | -]      无头运行一次任务
eidos exec resume <KEY | --last> [PROMPT | -]
eidos sessions [--all] [--json]    列出会话
eidos models [--json]              列出可用模型
eidos doctor                       检查 Runtime、沙盒与模型配置
"""


def _session_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("-C", "--cd", default=".", metavar="DIR", help="工作目录（默认当前目录）")
    parser.add_argument("-m", "--model", help="模型 ID 或名称")
    parser.add_argument("--api-key-env", metavar="NAME", help="从该环境变量读取 API Key，只保存在内存中")
    parser.add_argument("--reasoning", choices=REASONING_SELECTIONS, help="推理档位")
    parser.add_argument("--approval", choices=("manual", "auto-review", "full-access"), default="manual",
                        help="审批模式（默认 manual）")
    parser.add_argument("--dangerously-full-access", action="store_true",
                        help="与 --approval full-access 一起使用，确认放开全部权限")
    parser.add_argument("--allow-no-shell", action="store_true", help="Shell 沙盒不可用时仍然运行（Agent 没有 Shell）")


def _exec_parser(resume: bool) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="eidos exec resume" if resume else "eidos exec",
        description="恢复一个 exec 会话并继续" if resume else "以非交互方式运行一次任务",
    )
    if resume:
        parser.add_argument("--last", action="store_true", help="当前目录最近的会话")
        parser.add_argument("targets", nargs="*", metavar="KEY [PROMPT]",
                            help="会话 KEY 或其前缀（用 --last 时省略），然后是任务描述；- 表示从 stdin 读取")
    else:
        parser.add_argument("prompt", nargs="?", help="任务描述；- 表示从 stdin 读取")
    _session_options(parser)
    parser.add_argument("--on-approval", choices=("deny", "fail"), default="deny",
                        help="需要审批时：deny 拒绝并继续（默认），fail 停止并以 3 退出")
    parser.add_argument("--on-input", choices=("skip", "fail"), default="skip",
                        help="模型提问时：skip 跳过（默认），fail 停止并以 4 退出")
    parser.add_argument("--plan", action="store_true", help="以 Plan 模式运行")
    parser.add_argument("--output-format", choices=("text", "json", "stream-json"), default="text")
    parser.add_argument("-o", "--output-last-message", metavar="FILE", help="把最后一条回答写入文件")
    parser.add_argument("--timeout", type=parse_duration, metavar="DURATION", help="例如 90s、30m、2h")
    if not resume:
        parser.add_argument("--ephemeral", action="store_true", help="退出后删除会话目录")
    else:
        parser.set_defaults(ephemeral=False)
    return parser


def _interactive_parser(resume: bool) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="eidos resume" if resume else "eidos", usage=None if resume else USAGE,
                                     description="恢复交互式会话" if resume else "Eidos 交互式终端")
    if resume:
        parser.add_argument("session", nargs="?", help="会话 KEY 或其前缀（默认当前目录最近的会话）")
        parser.add_argument("--last", action="store_true", help="当前目录最近的会话")
    else:
        parser.add_argument("prompt", nargs="?", help="打开后立即发送的消息")
        parser.add_argument("--version", action="version", version=f"eidos {client_version()}")
    _session_options(parser)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    command = arguments[0] if arguments and arguments[0] in SUBCOMMANDS else None
    if command == "help":
        sys.stdout.write(USAGE)
        return 0
    if command == "exec":
        from eidos_cli.exec_command import run_exec

        resume = len(arguments) > 1 and arguments[1] == "resume"
        parser = _exec_parser(resume)
        parsed = parser.parse_args(arguments[2:] if resume else arguments[1:])
        if resume:
            targets = list(parsed.targets)
            parsed.session = None if parsed.last else (targets.pop(0) if targets else None)
            if not parsed.last and parsed.session is None:
                parser.error("需要会话 KEY，或使用 --last")
            if len(targets) > 1:
                parser.error("参数过多")
            parsed.prompt = targets[0] if targets else None
        return run_exec(parsed, resume=resume)
    if command == "sessions":
        from eidos_cli.sessions import list_sessions

        parser = argparse.ArgumentParser(prog="eidos sessions", description="列出 CLI 会话")
        parser.add_argument("--all", action="store_true", help="列出所有目录的会话")
        parser.add_argument("--json", action="store_true")
        parser.add_argument("-C", "--cd", default=".", metavar="DIR")
        parsed = parser.parse_args(arguments[1:])
        return list_sessions(workspace=None if parsed.all else Path(parsed.cd).expanduser().resolve(),
                             as_json=parsed.json)
    if command == "models":
        from eidos_cli.sessions import list_models

        parser = argparse.ArgumentParser(prog="eidos models", description="列出可用模型")
        parser.add_argument("--json", action="store_true")
        return list_models(as_json=parser.parse_args(arguments[1:]).json)
    if command == "doctor":
        from eidos_cli.sessions import doctor

        argparse.ArgumentParser(prog="eidos doctor").parse_args(arguments[1:])
        return doctor()
    resume = command == "resume"
    parsed = _interactive_parser(resume).parse_args(arguments[1:] if resume else arguments)
    if parsed.approval == "full-access" and not parsed.dangerously_full_access:
        sys.stderr.write("eidos：--approval full-access 需要同时加 --dangerously-full-access。\n")
        return int(ExitCode.USAGE)
    from eidos_cli.interactive import run_interactive

    return run_interactive(parsed, resume=resume)
