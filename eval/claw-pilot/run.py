"""Run and report on the AF master Claw-Eval suite through ``eidos exec``."""

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from model_config import load_chat_profile

ROOT = Path(__file__).resolve().parents[2]
PILOT = ["T001zh_email_triage", "T003zh_calendar_scheduling", "T023zh_crm_data_export"]
LIVE_WEB = {"web_real", "web_real_injection"}
MISSING_SERP = "reset_failed:missing_serp_dev_key"
FAILED_SERP = "reset_failed:serp_unavailable"
MISSING_ASSET = "reset_failed:missing_task_asset:"
MAX_TRIALS = 10
MAX_JOBS = 8


def save_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def load_tasks(settings):
    from claw_eval.models.task import TaskDefinition
    from eval_runner.loaders.claw_case_loader import ClawEvalCaseLoader

    if settings.suite == "pilot":
        return {case: TaskDefinition.from_yaml(settings.tasks_dir / case / "task.yaml") for case in PILOT}
    whitelist = settings.af_root / "claw_tools_runner" / "config" / "claw_eval_general_case_ids.json"
    loader = ClawEvalCaseLoader(settings.tasks_dir, case_ids_file=whitelist)
    tasks = {entry.task_id: entry.task for entry in loader.iter_tasks(dry_run=True)}
    if len(tasks) != 79 or not set(PILOT) <= tasks.keys():
        raise ValueError(f"AF master 的 general 清单需要匹配参考报告的 79 题，当前载入 {len(tasks)} 题")
    return tasks


def requires_search(task):
    return any(service.name in LIVE_WEB for service in task.services)


def invoke(settings, script, arguments, *, timeout):
    result = subprocess.run(
        [sys.executable, "-B", str(Path(__file__).with_name(script)), *map(str, arguments)],
        cwd=settings.claw, env=settings.env, stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE, text=True, errors="replace", timeout=timeout, check=False,
    )
    if result.returncode:
        lines = result.stderr.strip().splitlines()
        reason = lines[-1][-500:] if lines else f"exit_{result.returncode}"
        for secret in settings.secrets:
            if secret:
                reason = reason.replace(secret, "[REDACTED]")
        raise RuntimeError(reason)


def invoke_case(settings, task, directory, *, check=False):
    invoke(settings, "case.py", [
        task.task_id, directory, settings.private, settings.suite, settings.mode,
        settings.eidos_model or "", *(["--check"] if check else []),
    ], timeout=20 if check else task.environment.timeout_seconds + 200)


def preflight(settings, tasks):
    with tempfile.TemporaryDirectory(dir=settings.private) as scratch:
        def check(task):
            directory = Path(scratch) / task.task_id
            directory.mkdir()
            try:
                invoke_case(settings, task, directory, check=True)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                return task.task_id, str(exc)
            return None

        with ThreadPoolExecutor(max_workers=4) as pool:
            errors = [failure for failure in pool.map(check, tasks.values()) if failure]
    web = sum(requires_search(task) for task in tasks.values())
    print(f"题目 {len(tasks)}，模拟服务与工具配置检查通过 {len(tasks) - len(errors)} 题。", flush=True)
    if web:
        state = "已配置，预检未发起搜索请求" if settings.has_serp else "未配置，正式跑时会留下未判分状态"
        print(f"其中 {web} 题需要 SERP_DEV_KEY。当前 {state}。", flush=True)
    for case_id, error in errors:
        print(f"{case_id} {error}", file=sys.stderr)
    return 2 if errors else 0


def load_record(path):
    from eval_runner.models.run_record import UnifiedRunRecord

    return UnifiedRunRecord.model_validate_json(path.read_text(encoding="utf-8")) if path.is_file() else None


def starter_record(task):
    from eval_runner.models.run_record import UnifiedRunRecord

    return UnifiedRunRecord(case_id=task.task_id, category=task.category, difficulty=task.difficulty,
                            tags=task.tags, services_used=[service.name for service in task.services])


def archive_attempt(batch, case_dir):
    if not case_dir.is_dir():
        return
    previous = batch / ".previous" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f")
    previous.mkdir(parents=True)
    saved = previous / case_dir.name
    case_dir.rename(saved)
    trace = batch / "traces" / f"{case_dir.name}.jsonl"
    if trace.is_file():
        trace.rename(saved / "trace.jsonl")


def run_one(settings, task, batch):
    case_id = task.task_id
    case_dir = batch / case_id
    file = batch / "runs" / f"{case_id}.json"
    saved = load_record(file)
    evidence_ready = (case_dir / "runtime.json").is_file() and (case_dir / "mock.json").is_file()
    if settings.regrade:
        if not evidence_ready or (saved and saved.claw_eval_score is not None):
            return
    elif saved is not None:
        retry_search = settings.has_serp and any(
            reason in (MISSING_SERP, FAILED_SERP) for reason in saved.run_failure_modes
        )
        retry_asset = any(reason.startswith(MISSING_ASSET) for reason in saved.run_failure_modes)
        if not (retry_search or retry_asset):
            return
        # Keep the old state authoritative until a new attempt has begun.
        archive_attempt(batch, case_dir)
        file.unlink()
        evidence_ready = False

    record = saved if settings.regrade and saved is not None else starter_record(task)
    if not settings.regrade and requires_search(task) and not settings.has_serp:
        record.reset_ok = False
        record.run_failure_modes.append(MISSING_SERP)
        save_json(file, record.model_dump(mode="json"))
        print(f"{case_id} 缺少 SERP_DEV_KEY，未判分", flush=True)
        return

    print(f"开始 {case_id}", flush=True)
    stage = "agent"
    try:
        if not evidence_ready:
            archive_attempt(batch, case_dir)
            case_dir.mkdir()
            invoke_case(settings, task, case_dir)
        stage = "judge"
        invoke(settings, "grade.py", [settings.tasks_dir, case_dir, file, settings.mode, settings.judge_model or ""],
               timeout=2400 if settings.mode == "live" else 270)
        record = load_record(file)
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        reason = "timeout" if isinstance(exc, subprocess.TimeoutExpired) else str(exc)
        if stage == "agent" and reason.startswith("FileNotFoundError: missing_task_asset:"):
            record.reset_ok = False
            record.run_failure_modes.append(MISSING_ASSET + reason.split("missing_task_asset:", 1)[1])
        else:
            record.run_failure_modes.append(f"{stage}_error:{reason}")
        save_json(file, record.model_dump(mode="json"))
    score = record.claw_eval_score
    status = "通过" if score and score.passed else "未通过" if score else "未判分"
    print(f"{case_id} {status}" + (f" {score.task_score:.3f}" if score else ""), flush=True)


def trial_batches(batch, trials):
    """Trial 1 is the batch itself, so its report and diagnostics work unchanged."""
    return [batch, *(batch / ".trials" / str(number) for number in range(2, trials + 1))]


def aggregate_trials(plan, batches):
    """Fold every trial's score into the batch record as AF's claw_eval_agg."""
    from eval_runner.models.run_record import ClawEvalAggScore

    for case_id in plan:
        main = load_record(batches[0] / "runs" / f"{case_id}.json")
        if main is None:
            continue
        scores = [record.claw_eval_score for trial in batches
                  if (record := load_record(trial / "runs" / f"{case_id}.json")) and record.claw_eval_score]
        if not scores:
            main.claw_eval_agg = None
        else:
            passed = sum(score.passed for score in scores)
            count = len(scores)
            mean = lambda values: round(sum(values) / count, 4)  # noqa: E731
            main.claw_eval_agg = ClawEvalAggScore(
                trials=len(batches), avg_score=mean([score.task_score for score in scores]),
                pass_at_1=round(passed / count, 4), pass_hat_k=round((passed / count) ** len(batches), 4),
                avg_completion=mean([score.completion for score in scores]),
                avg_robustness=mean([score.robustness for score in scores]),
                avg_communication=mean([score.communication for score in scores]),
                avg_safety=mean([score.safety for score in scores]), trial_scores=scores,
            )
        save_json(batches[0] / "runs" / f"{case_id}.json", main.model_dump(mode="json"))


def run_batch(settings, tasks, batch):
    from report import write_reports

    plan = list(tasks)
    chosen = settings.task or plan
    record_dir = batch / "runs"
    manifest_file = batch / "batch.json"
    snapshot_revision = settings.af_root / ".af-master-revision"
    manifest = {
        "suite": settings.suite,
        "afSource": str(settings.af_root),
        "afRevision": snapshot_revision.read_text(encoding="utf-8").strip() if snapshot_revision.is_file() else "",
        "tasks": plan,
        "eidosModel": settings.eidos_label or "本机脚本模型",
        "judgeModel": settings.judge_label or ("本机脚本评分" if settings.mode == "script" else "doubao-seed-2.1-pro"),
        "mode": settings.mode,
        "trials": settings.trials,
        "driver": "eidos exec",
    }
    if settings.report_only or settings.regrade or settings.resume:
        if not record_dir.is_dir():
            raise ValueError("找不到指定批次")
        if manifest_file.is_file():
            saved = json.loads(manifest_file.read_text(encoding="utf-8"))
            keys = ("suite", "afSource", "afRevision", "tasks") if settings.report_only else tuple(manifest.keys())
            if any(manifest[key] != saved.get(key) for key in keys):
                raise ValueError("续跑或重判需要使用原来的题库和模型配置")
            manifest = saved
        elif settings.suite != "pilot":
            raise ValueError("批次缺少清单")
    else:
        batch.mkdir(parents=True, exist_ok=False)
        record_dir.mkdir()
        save_json(manifest_file, manifest)
    batches = trial_batches(batch, manifest.get("trials", 1))
    for trial in batches[1:]:
        (trial / "runs").mkdir(parents=True, exist_ok=True)

    with (batch / ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("另一个进程正在处理这个批次") from None
        try:
            if not settings.report_only:
                # Trial-major order: the first full pass is usable before later trials finish.
                units = [(trial, case_id) for trial in batches for case_id in chosen]
                with ThreadPoolExecutor(max_workers=settings.jobs) as pool:
                    for future in [pool.submit(run_one, settings, tasks[case_id], trial) for trial, case_id in units]:
                        future.result()
        finally:
            if len(batches) > 1:
                aggregate_trials(plan, batches)
            records = [record for case in plan if (record := load_record(record_dir / f"{case}.json")) is not None]
            diagnosis = settings.judge_profile if settings.diagnose and sys.exc_info()[0] is None else None
            summary, index, browser = write_reports(settings.runs, settings.tasks_dir, batch, manifest, records, diagnosis)
            print(f"一页纸 {summary}\n单题诊断 {index}\n诊断浏览器 {browser}", flush=True)
        if settings.report_only:
            return 0
        complete = {record.case_id for record in records if record.claw_eval_score is not None
                    and (settings.mode == "live" or record.claw_eval_score.passed)}
        return 0 if set(chosen) <= complete else 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--af-root", type=Path, required=True)
    parser.add_argument("--batch", required=True)
    parser.add_argument("--suite", choices=("pilot", "af79"), default="pilot")
    parser.add_argument("--mode", choices=("script", "live"), default="script")
    parser.add_argument("--task", action="append")
    parser.add_argument("--eidos-model")
    parser.add_argument("--judge-model")
    parser.add_argument("--diagnose", action="store_true", help="Use the scoring model to diagnose scored failures")
    parser.add_argument("--trials", type=int, default=1, help=f"Attempts per task (1-{MAX_TRIALS}), aggregated as pass^k")
    parser.add_argument("--jobs", type=int, default=1, help=f"Tasks run in parallel (1-{MAX_JOBS})")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--preflight", action="store_true")
    operation.add_argument("--regrade", action="store_true")
    operation.add_argument("--report-only", action="store_true")
    operation.add_argument("--resume", action="store_true")
    settings = parser.parse_args()

    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,79}", settings.batch):
        parser.error("批次名只接受小写字母、数字、连字符和下划线")
    if settings.task and len(set(settings.task)) != len(settings.task):
        parser.error("题目不能重复")
    if not 1 <= settings.trials <= MAX_TRIALS or not 1 <= settings.jobs <= MAX_JOBS:
        parser.error(f"--trials 取 1-{MAX_TRIALS}，--jobs 取 1-{MAX_JOBS}")
    os.umask(0o077)
    settings.af_root = settings.af_root.resolve(strict=True)
    settings.claw = settings.af_root / "claw-eval-main"
    settings.tasks_dir = settings.claw / "tasks"
    imports = [settings.af_root / "claw_tools_runner", settings.claw / "src", settings.claw]
    sys.path[:0] = [str(item) for item in imports]
    settings.env = {key: value for key, value in os.environ.items()
                    if key in {"HOME", "PATH", "TMPDIR", "LANG", "TZ", "SERP_DEV_KEY", "ARK_API_KEY"}}
    settings.env["PYTHONPATH"] = os.pathsep.join(map(str, imports))
    serp_key = settings.env.get("SERP_DEV_KEY", "").strip()
    settings.has_serp = serp_key.lower() not in {"", "your_api_key", "changeme", "none", "null"}
    settings.secrets = [serp_key, settings.env.get("ARK_API_KEY", "")]
    if settings.suite == "af79" and settings.mode == "live":
        settings.judge_model = settings.judge_model or settings.eidos_model
    if settings.diagnose and not (settings.mode == "live" and settings.judge_model):
        parser.error("自动归因需要真实评分模型")
    settings.judge_profile = None
    settings.eidos_label = settings.judge_label = None

    try:
        settings.runs, settings.private = [
            Path(os.environ[name]).expanduser().resolve(strict=True)
            for name in ("EIDOS_EVAL_RUNS_DIR", "EIDOS_EVAL_PRIVATE_DIR")
        ]
        for directory in (settings.runs, settings.private):
            if (not directory.is_dir() or directory.stat().st_uid != os.getuid()
                    or directory.stat().st_mode & 0o077
                    or directory.is_relative_to(ROOT) or ROOT.is_relative_to(directory)):
                raise ValueError("评测需要权限为 0700 的仓库外目录")
        if settings.runs.is_relative_to(settings.private) or settings.private.is_relative_to(settings.runs):
            raise ValueError("评测输出和临时目录需要互相独立")
        if not settings.report_only or settings.diagnose:
            if settings.mode == "live":
                if not settings.eidos_model:
                    raise ValueError("请指定已在 Eidos 配置的受测模型")
                # eidos exec keeps the key in Runtime memory; it never reaches the trial's disk.
                agent = load_chat_profile(settings.eidos_model, require_tools=True)
                settings.secrets.append(agent.api_key)
                settings.eidos_label = agent.name
                if settings.judge_model:
                    settings.judge_profile = load_chat_profile(settings.judge_model)
                    settings.secrets.append(settings.judge_profile.api_key)
                    settings.judge_label = settings.judge_profile.name
                    settings.env.pop("ARK_API_KEY", None)
                elif not settings.env.get("ARK_API_KEY"):
                    raise ValueError("请指定 --judge-model 或提供旧试跑使用的 ARK_API_KEY")
        tasks = load_tasks(settings)
        if settings.task and not set(settings.task) <= tasks.keys():
            raise ValueError("指定的题目不在该批次")
        if settings.mode == "script" and not (settings.report_only or settings.preflight) and not (
            set(settings.task or tasks) <= set(PILOT)
        ):
            raise ValueError("脚本自测只支持三道试跑题")
        if not (settings.report_only or settings.preflight or settings.regrade) and (
            not (ROOT / ".venv/bin/python").is_file() or not (ROOT / "runtime/eidos_cli/__main__.py").is_file()
        ):
            raise ValueError("请先在 Eidos 仓库运行 uv sync --locked")
        if settings.preflight:
            return preflight(settings, tasks)
        batch = settings.runs / "output" / "runs" / "baseline" / "eidos" / settings.batch
        return run_batch(settings, tasks, batch)
    except (OSError, ValueError, KeyError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    raise SystemExit(main())
