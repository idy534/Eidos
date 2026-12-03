"""Run isolated workflow cases, score saved evidence, and publish reports."""

import argparse
import asyncio
import fcntl
import os
import re
import shutil
import sys
from contextlib import ExitStack, suppress
from pathlib import Path

from pydantic import ValidationError

from .evidence import collect
from .fixture_server import TOOL_PREFIX, serve_fixtures, validate_fixtures
from .model_config import load_chat_profile, matched_profile
from .report import load_results, write_report
from .scoring import score_case
from .suite import Suite, read_bytes, read_json, save_json

ROOT = Path(__file__).resolve().parents[2]


def output_directories():
    paths = []
    for key in ("EIDOS_EVAL_RUNS_DIR", "EIDOS_EVAL_PRIVATE_DIR"):
        value = Path(os.environ[key]).expanduser()
        if not value.is_absolute():
            raise ValueError(f"{key} 需要绝对路径")
        directory = value.resolve()
        if directory.is_relative_to(ROOT) or ROOT.is_relative_to(directory):
            raise ValueError("评测目录需要在源码之外")
        paths.append(directory)
    runs, private = paths
    if runs.is_relative_to(private) or private.is_relative_to(runs):
        raise ValueError("评测输出和临时目录需要互相独立")
    for directory in paths:
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        state = directory.stat()
        if (
            not directory.is_dir()
            or state.st_mode & 0o077
            or state.st_uid != os.getuid()
        ):
            raise ValueError("评测目录需要由当前用户拥有，权限为 0700")
    return runs / "workflows", private


def check_id(value):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,79}", value):
        raise ValueError("批次编号无效")
    return value


async def attempt(case, directory, private, settings):
    if directory.exists():
        # A stopped attempt may have valid evidence and is usually only scored.
        # Preserve partial evidence before starting a fresh Runtime.
        archives = directory.parent.parent / "previous"
        archives.mkdir(exist_ok=True)
        ordinal = 1
        while (archives / f"{case.id}-{ordinal}").exists():
            ordinal += 1
        directory.rename(archives / f"{case.id}-{ordinal}")
    directory.mkdir()
    async with serve_fixtures(case, directory) as plugin:
        script = None
        if settings["mode"] == "scripted":
            script = {
                "answer": case.script.answer,
                "calls": [
                    {
                        "id": f"call-{i}",
                        "name": call.tool
                        if call.tool == "run_shell" and case.allowShell
                        else TOOL_PREFIX + call.tool,
                        "args": call.arguments,
                    }
                    for i, call in enumerate(case.script.calls, 1)
                ],
            }
        file = directory / "input.json"
        save_json(
            file,
            {
                "taskId": case.id,
                "prompt": case.prompt,
                "privateRoot": str(private),
                "budget": {
                    "agentSeconds": case.seconds,
                    "maxModelCalls": case.maxCalls,
                    "diskMiB": 128,
                },
                "allowShell": case.allowShell,
                "script": script,
                "pluginPath": str(plugin) if plugin else None,
                "modelName": settings["model"],
                "modelIdentity": settings.get("modelIdentity"),
                "allowRuntimeKeyFile": settings["allowRuntimeKeyFile"],
            },
        )
        env = {
            k: v
            for k, v in os.environ.items()
            if k in {"HOME", "PATH", "TMPDIR", "TZ", "LANG"}
        }
        worker = await asyncio.create_subprocess_exec(
            "node",
            str(Path(__file__).with_name("attempt.mjs")),
            str(file),
            cwd=ROOT,
            env=env,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            exit_code = await asyncio.wait_for(worker.wait(), case.seconds + 155)
        finally:
            if worker.returncode is None:
                with suppress(ProcessLookupError):
                    worker.terminate()
                try:
                    await asyncio.wait_for(worker.wait(), 40)
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        worker.kill()
                    await worker.wait()
        if exit_code:
            raise RuntimeError(f"runner_exit_{exit_code}")


def run_case(case, batch, private, settings, judge, *, regrade):
    directory = batch / "attempts" / case.id
    result_file = batch / "results" / f"{case.id}.json"
    prior = read_json(result_file) if result_file.is_file() else None
    has_capture = (directory / "runtime.json").is_file()
    if prior is not None and (
        prior["score"] is not None or (has_capture and not regrade)
    ):
        return
    if regrade and not has_capture:
        return
    reason = None
    try:
        if not has_capture:
            asyncio.run(attempt(case, directory, private, settings))
        record = score_case(case, collect(directory), judge, directory)
    except TimeoutError:
        reason = "runner_timeout"
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        reason = (
            str(error)
            if re.fullmatch(r"runner_exit_-?\d+", str(error))
            else "evidence_error_" + type(error).__name__
        )
    if reason:
        record = {
            "id": case.id,
            "title": case.title,
            "score": None,
            "passed": None,
            "reason": reason,
            "checks": [],
        }
    save_json(result_file, record)
    print(
        f"{case.id} {record['score'] if record['score'] is not None else record['reason']}",
        flush=True,
    )


def lock_batch(stack, batch, *, shared=False):
    handle = stack.enter_context((batch / ".lock").open("a"))
    try:
        fcntl.flock(
            handle, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB
        )
    except BlockingIOError:
        raise ValueError(f"批次正在运行 {batch.name}") from None


def references(args, root, batch, manifest, locks):
    file = batch / "report-sources.json"
    names = args.include_batch or (read_json(file) if file.is_file() else [])
    if len(set(names)) != len(names) or batch.name in names:
        raise ValueError("报告来源需要是不同的批次")
    sources = []
    for name in names:
        source = root / check_id(name)
        lock_batch(locks, source, shared=True)
        saved = read_json(source / "manifest.json")
        identity_keys = ("modelIdentity", "judgeIdentity")
        unverifiable = any(
            (config["mode"] == "live" and not config.get("modelIdentity"))
            or (config.get("judge") and not config.get("judgeIdentity"))
            for config in (manifest, saved)
        )
        if unverifiable or any(
            saved.get(k) != manifest.get(k)
            for k in ("suite", "mode", "model", "judge", *identity_keys)
        ):
            raise ValueError(f"报告来源与当前题集或模型不一致 {name}")
        sources.append(source)
    return sources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", type=Path)
    parser.add_argument("--batch")
    parser.add_argument("--task", action="append")
    parser.add_argument("--model")
    parser.add_argument("--judge-model")
    parser.add_argument("--allow-runtime-key-file", action="store_true")
    parser.add_argument(
        "--include-batch",
        action="append",
        help="Use supplemental records in a report-only run",
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--preflight", action="store_true")
    group.add_argument("--resume", action="store_true")
    group.add_argument("--regrade", action="store_true")
    group.add_argument("--report-only", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.include_batch and not args.report_only:
            raise ValueError("--include-batch 用于 --report-only")
        if args.preflight:
            if not args.suite:
                raise ValueError("--preflight 需要 --suite")
            suite = Suite.model_validate_json(read_bytes(args.suite))
            for case in suite.cases:
                validate_fixtures(case)
            print(f"{len(suite.cases)} 题通过预检")
            return 0
        if not (args.regrade or args.report_only) and (
            sys.platform != "darwin"
            or not shutil.which("node")
            or not (ROOT / "dist/main/runtime-client.js").is_file()
            or not (ROOT / ".venv/bin/python").is_file()
        ):
            raise ValueError("请在 macOS 上准备 .venv 和 pnpm build:main")
        root, private = output_directories()
        batch = root / check_id(args.batch or "")
        existing = args.resume or args.regrade or args.report_only
        if existing:
            if args.suite or args.model or args.judge_model:
                raise ValueError("续跑、重判和重建报告使用批次保存的题集和模型")
            if not batch.is_dir():
                raise ValueError("找不到批次")
        else:
            if not args.suite:
                raise ValueError("新批次需要 --suite")
            suite = Suite.model_validate_json(read_bytes(args.suite))
            for case in suite.cases:
                validate_fixtures(case)
            ids = [case.id for case in suite.cases]
            planned = args.task or ids
            if len(set(planned)) != len(planned) or not set(planned) <= set(ids):
                raise ValueError("选中的题目无效或重复")
            manifest = {
                "suite": suite.model_dump(mode="json", by_alias=True),
                "planned": planned,
                "mode": "live" if args.model else "scripted",
                "model": args.model,
                "judge": args.judge_model,
                "allowRuntimeKeyFile": args.allow_runtime_key_file,
            }
            selected = [case for case in suite.cases if case.id in planned]
            if not args.model and (
                args.judge_model
                or any(case.script is None or case.rubric for case in selected)
            ):
                raise ValueError("脚本评测要求每题有脚本和规则检查")
            if (
                args.model
                and any(case.rubric for case in selected)
                and not args.judge_model
            ):
                raise ValueError("题目含评分标准，需要 --judge-model")
            if args.model:
                model = load_chat_profile(args.model, require_tools=True)
                if model.api_key and not args.allow_runtime_key_file:
                    raise ValueError("需要 --allow-runtime-key-file 确认临时凭据文件")
                manifest["modelIdentity"] = model.identity
            if args.judge_model:
                manifest["judgeIdentity"] = load_chat_profile(args.judge_model).identity
            batch.mkdir(parents=True, exist_ok=False)
            (batch / "attempts").mkdir()
            (batch / "results").mkdir()
            save_json(batch / "manifest.json", manifest)
        with ExitStack() as locks:
            lock_batch(locks, batch)
            manifest = read_json(batch / "manifest.json")
            suite = Suite.model_validate(manifest["suite"])
            chosen = args.task or manifest["planned"]
            if len(set(chosen)) != len(chosen) or not set(chosen) <= set(
                manifest["planned"]
            ):
                raise ValueError("题目不在批次中或重复")
            sources = references(args, root, batch, manifest, locks)
            if not args.report_only:
                if not args.regrade:
                    matched_profile(
                        manifest["model"],
                        manifest.get("modelIdentity"),
                        require_tools=True,
                    )
                judge = matched_profile(
                    manifest["judge"], manifest.get("judgeIdentity")
                )
                try:
                    for case in suite.cases:
                        if case.id in chosen:
                            run_case(
                                case,
                                batch,
                                private,
                                manifest,
                                judge,
                                regrade=args.regrade,
                            )
                finally:
                    print(write_report(batch, manifest, sources)[0], flush=True)
                results = load_results(batch)
                return (
                    0
                    if all(
                        id_ in results and results[id_][1]["score"] is not None
                        for id_ in chosen
                    )
                    else 2
                )
            print(write_report(batch, manifest, sources)[0])
            if args.include_batch:
                save_json(batch / "report-sources.json", args.include_batch)
            return 0
    except KeyboardInterrupt:
        return 130
    except ValidationError as error:
        parser.error("题目或工具定义格式无效: " + type(error).__name__)
    except (OSError, ValueError, KeyError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    raise SystemExit(main())
