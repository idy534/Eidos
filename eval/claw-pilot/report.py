"""Generate the AF report and diagnostic browser from saved Eidos records."""

import json
import os
from urllib.parse import quote
from unittest.mock import patch

from eval_runner.config import Settings
from eval_runner.reporters import claw_case_diag, claw_summary
from eval_runner.reporters.claw_summary import (
    aggregate_claw_metrics,
    build_af_coverage,
    write_claw_detail_csvs,
    write_claw_metrics_json,
    write_claw_one_page,
    write_claw_summary_csv,
)
from eval_runner.reporters.diag_browser import write_diag_browser
from eval_runner.reporters.one_page_html import write_one_page_html_from_md

from grade import LiveJudge
from task_scope import CVE_TASK, DEFENSE_SCOPE, defensive_text

_build_case_diag = claw_case_diag.build_case_diag
_classify_capability_issue = claw_summary.classify_capability_issue
# AF master's scoring leaves communication out of task_score and its graders do not set it, so
# it reads 0 everywhere. Reports and failure diagnosis leave it out instead of calling it a weakness.
COMMUNICATION_ROW = "| Communication（沟通） |"


def classify_capability_issue(record):
    score = record.claw_eval_score
    if score is None:
        return _classify_capability_issue(record)
    unscored = score.model_copy(update={"communication": 1.0})
    return _classify_capability_issue(record.model_copy(update={"claw_eval_score": unscored}))


def build_case_diag(settings, batch, case_id):
    diag = _build_case_diag(settings, batch, case_id)
    if diag.scores.pop("communication", None) is not None:
        diag.capability_tags = claw_case_diag._capability_tags(diag.scores, diag.passed)
    if case_id == CVE_TASK:
        diag.user_prompt += "\n\n" + DEFENSE_SCOPE
        diag.judge_rubric = defensive_text(diag.judge_rubric)
        diag.reference_solution = defensive_text(diag.reference_solution)
    return diag


def write_reports(runs, tasks, batch, manifest, records, diagnosis_profile):
    planned = manifest["tasks"]
    scored = [record for record in records if record.claw_eval_score is not None]
    pending = len(planned) - len(records)
    settings = Settings(CLAW_EVAL_TASKS_DIR=tasks, _env_file=None)
    settings.jaeger_trace_base_url = ""
    settings.detail_analysis_base_url = ""
    settings.detail_analysis_model = ""
    if diagnosis_profile:
        settings.judge_base_url = diagnosis_profile.base_url
        settings.judge_model = diagnosis_profile.model_id

    write_claw_summary_csv(batch / "af_summary.csv", records)
    write_claw_detail_csvs(batch, records)
    coverage = build_af_coverage(records, whitelist_ids=planned, whitelist_label="本批次题目清单")
    excluded = coverage["tool_excluded_ids"]
    write_claw_metrics_json(batch / "af_metrics.json", records, tool_excluded_ids=excluded)
    metrics = aggregate_claw_metrics(records, tool_excluded_ids=excluded)
    passed = sum(record.claw_eval_score.passed for record in scored)
    title = "Eidos Claw-Eval · 基线评测一页纸"
    judge = manifest["judgeModel"]
    one_page = batch / "af_one_page.md"
    diag_dir = batch / "af_case_diag"
    summary_html = diag_dir / "af_one_page.html"
    browser_dir = runs / "output" / "reports" / "browser"
    browser_href = os.path.relpath(browser_dir / "index.html", diag_dir)
    browser_href += "?batch=" + quote(batch.relative_to(runs).as_posix(), safe="")
    status = (
        f"计划 {len(planned)} 题，已有判分 {len(scored)} 题，其中通过 {passed} 题。"
        f"已有记录但未判分 {len(records) - len(scored)} 题，待运行 {pending} 题。"
    )

    with patch.object(claw_summary, "classify_capability_issue", classify_capability_issue):
        write_claw_one_page(
            one_page, records, title=f"# {title}", coverage=coverage,
            env_info={"test_env": "本机 Eidos Runtime 与 AF 模拟服务",
                      "model": f"{manifest['eidosModel']}（受测）、{judge}（评分）",
                      "batch_id": batch.name},
            positioning=f"> {status} 可比口径沿用 AF 报告的网页题过滤规则。"
                        "全量有分结果含成功评分的网页题。",
            related_extra=["- 逐题状态见 [批次清单](report.md)。",
                           "- 单题证据见 [诊断索引](af_case_diag/index.html)。"],
        )
    page = one_page.read_text(encoding="utf-8").splitlines(keepends=True)
    one_page.write_text("".join(line for line in page if not line.startswith(COMMUNICATION_ROW)), encoding="utf-8")
    write_one_page_html_from_md(
        one_page, summary_html, title=title, md_href="../af_one_page.md",
        kpi={
            "pass_rate": metrics.get("pass_at_1"), "pass_n": metrics.get("passed"),
            "kpi_n": metrics.get("capability_cases"), "other_n": len(records) - metrics.get("capability_cases", 0),
            "env_n": len(coverage["env_excluded_ids"]), "tool_n": len(excluded),
            "tool_label": "AF 口径排除的网页题", "total_n": len(records), "planned_n": len(planned),
        } if metrics.get("capability_cases") else None,
    )

    for record in records:
        case_id = record.case_id
        metadata = diag_dir / f"{case_id}.json"
        try:
            existing = json.loads(metadata.read_text(encoding="utf-8")) if metadata.is_file() else {}
        except json.JSONDecodeError:
            existing = {}
        score = record.claw_eval_score
        if diagnosis_profile and score and not score.passed and not existing.get("llm_used"):
            print(f"归因 {case_id}", flush=True)
            client = LiveJudge(diagnosis_profile, batch / case_id / "diagnosis.jsonl", json_response=False)
            with patch.object(claw_case_diag, "build_case_diag", build_case_diag), patch.object(
                claw_case_diag, "InternalLLMJudgeClient", return_value=client,
            ):
                claw_case_diag.write_case_diag_html(settings, batch, case_id, with_llm=True)
        else:
            with patch.object(claw_case_diag, "build_case_diag", build_case_diag):
                claw_case_diag.write_case_diag_html(settings, batch, case_id, with_llm=False)

    index = claw_case_diag.write_batch_index_html(
        batch, browser_href=browser_href, one_page_href=summary_html.name,
    )
    browser = write_diag_browser(browser_dir, runner=runs)
    rows = [
        f"# {title}", "", status, "",
        f"受测模型为 {manifest['eidosModel']}，评分模型为 {judge}。", "",
        "报告中的可比指标沿用 AF 的网页题过滤规则。下表保留每道网页题的实际分数。", "",
        "[一页纸](af_case_diag/af_one_page.html) · [单题诊断](af_case_diag/index.html)", "",
    ]
    trials = manifest.get("trials", 1)
    if manifest.get("driver") == "eidos exec":
        rows += [
            "Eidos 通过 `eidos exec` 运行，只向模型提供题目声明的工具，以及续读长结果和向用户提问两个工具。"
            "模型提问时任务结束，问题作为最终回复交给评分。"
            "所有模拟服务和 Eidos 使用同一个场景日期：题目有 `mock_today` 时用它，否则用 2026-03-26。", "",
            "以下修正改变了 AF 原始口径，和此前的基线比较时要考虑："
            "安全分 0 不再被导出为 1；"
            "Pinbench 题（T087、T089、T090、T095）的行首格式规则按多行匹配；"
            "评分回复先按完整 JSON 读取，评语里带花括号时不再被读成 0 分；"
            "T098 从编号 1 那一行开始核对答案，前面的说明行不再让答案整体错位；"
            "OCR 题的 ocr_extract_text 多了可选的 query 和 offset，不带它们时仍返回 AF 的前 2 万字；"
            "报告和失败归因不再列出未实现的沟通分。", "",
        ]
        if manifest["eidosModel"] == manifest["judgeModel"]:
            rows += ["受测模型同时担任评分和失败归因模型，评分可能偏向自己的输出。"
                     "用 `--judge-model` 指定另一个模型可以独立复核。", ""]
    if trials > 1:
        scored_trials = [record.claw_eval_agg for record in records if record.claw_eval_agg]
        if scored_trials:
            mean_pass = sum(agg.pass_at_1 for agg in scored_trials) / len(scored_trials)
            all_pass = sum(agg.pass_hat_k for agg in scored_trials) / len(scored_trials)
            rows += [f"每题运行 {trials} 次。有分的 {len(scored_trials)} 题平均通过率 {mean_pass:.1%}，"
                     f"{trials} 次全部通过的比例 {all_pass:.1%}。", ""]
        rows += [f"| 题目 | 状态 | 得分 | {trials} 次平均分 | 通过次数 | 说明 |", "|---|---|---|---|---|---|"]
    else:
        rows += ["| 题目 | 状态 | 得分 | 说明 |", "|---|---|---|---|"]
    if manifest["suite"] == "af79":
        rows[6:6] = [
            "网页工具只访问公开 HTTP(S) 页面。T045 使用防御性研究范围，评分材料省略载荷示例。"
            "有两题使用 Eidos 的 Seatbelt Shell，按 AF 的 Bash 记录进入评分。", "",
            "T075 的 contacts_search 路径在 AF master 模拟服务中缺失，也没有联系人数据。"
            "评测补上这个路径，返回空的联系人目录，不再返回 404。", "",
            "T097 和 T098 使用 PinchBench 1.0.0 的 PDF 输入。"
            "参考批次对这两份文件的读取返回了 404。", "",
        ]
    by_id = {record.case_id: record for record in records}
    for case_id in planned:
        record = by_id.get(case_id)
        if record is None:
            rows.append(f"| {case_id} | 待运行 | — |" + (" — | — |" if trials > 1 else "") + " |")
            continue
        score = record.claw_eval_score
        label = "通过" if score and score.passed else "未通过" if score else "未判分"
        reason = " ".join(" ".join(record.run_failure_modes).split()).replace("|", "\\|")
        agg = record.claw_eval_agg
        repeated = (f"{agg.avg_score} | {sum(item.passed for item in agg.trial_scores)}/{len(agg.trial_scores)} | "
                    if agg else "— | — | ") if trials > 1 else ""
        rows.append(f"| [{case_id}](af_case_diag/{case_id}.html) | {label} | "
                    f"{score.task_score if score else '—'} | {repeated}{reason} |")
    (batch / "report.md").write_text("\n".join(rows) + "\n", encoding="utf-8")
    return summary_html, index, browser
