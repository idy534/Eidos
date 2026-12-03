"""Publish case reports from saved records and redacted traces."""

import csv
from html import escape

from .suite import read_json


def make_page(title, body):
    return f"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title>
<style>
body{{font:16px system-ui;margin:32px auto;padding:0 16px;max-width:1100px;color:#1b2533}}
table{{border-collapse:collapse;width:100%}}
th,td{{padding:8px;text-align:left;border-bottom:1px solid #dbe1e8}}
th{{background:#f2f5f9}}
pre{{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f5f9;padding:12px}}
a{{color:#164da2}}
</style></head>
<body>{body}</body></html>
"""


def csv_text(text):
    return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text


def label(record):
    if record["score"] is None:
        return "未判分"
    return "通过" if record["passed"] else "未通过"


def load_results(batch):
    return {
        file.stem: (batch, read_json(file))
        for file in (batch / "results").glob("*.json")
    }


def write_report(batch, manifest, sources):
    rows = []
    results = load_results(batch)
    for source in sources:
        for case_id, candidate in load_results(source).items():
            original = results.get(case_id)
            if original is None or (
                original[1]["score"] is None and candidate[1]["score"] is not None
            ):
                results[case_id] = candidate
    report = batch / "report"
    diagnostics = report / "cases"
    diagnostics.mkdir(parents=True, exist_ok=True)
    active = set(manifest["planned"])
    for case in manifest["suite"]["cases"]:
        case_id, title = case["id"], case["title"]
        if case_id not in active:
            continue
        if case_id not in results:
            rows.append((case_id, title, None, "待运行", "", ""))
            continue
        source, record = results[case_id]
        status = label(record)
        reason = record.get("reason") or ""
        evidence_file = source / "attempts" / case_id / "workflow-trace.json"
        evidence = read_json(evidence_file) if evidence_file.is_file() else {}
        plain = f"<p>状态 {escape(status)} · 得分 {record['score'] if record['score'] is not None else '—'}</p>"
        if reason:
            plain += f"<p>{escape(reason)}</p>"
        if evidence:
            plain += f"<h2>回答</h2><pre>{escape(evidence['answer'])}</pre><h2>工具记录</h2><ul>"
            for item in evidence["timeline"]:
                if item["kind"] == "tool":
                    plain += (
                        "<li>"
                        + escape(f"{item['name']} · {item['status']} · {item['code']}")
                        + "</li>"
                    )
            plain += "</ul>"
        if record["checks"]:
            plain += "<h2>规则检查</h2><ul>"
            for check in record["checks"]:
                plain += (
                    "<li>"
                    + escape(
                        f"{check['kind']} · {check['value']} · {'通过' if check['passed'] else '未通过'}"
                    )
                    + "</li>"
                )
            plain += "</ul>"
        (diagnostics / f"{case_id}.html").write_text(
            make_page(
                title,
                f'<a href="../index.html">返回报告</a><h1>{escape(title)}</h1>'
                f"<p>来源批次 {escape(source.name)}</p>{plain}",
            ),
            encoding="utf-8",
        )
        rows.append((case_id, title, record["score"], status, source.name, reason))

    counts = {
        value: sum(row[3] == value for row in rows)
        for value in ("通过", "未通过", "未判分", "待运行")
    }
    scored = counts["通过"] + counts["未通过"]
    lines = [
        f"<h1>{escape(manifest['suite']['name'])} · {escape(batch.name)}</h1>",
        f"<p>计划 {len(rows)} 题，已有分数 {scored} 题。"
        + "，".join(f"{k} {v} 题" for k, v in counts.items())
        + "。</p>",
        '<p><a href="scores.csv">导出 CSV</a></p>',
        "<table><thead><tr><th>题目<th>状态<th>得分<th>来源批次<th>说明</tr></thead><tbody>",
    ]
    for case_id, title, score, status, source, reason in rows:
        case_label = escape(f"{case_id} {title}")
        if source:
            case_label = f'<a href="cases/{case_id}.html">{case_label}</a>'
        lines.append(
            f"<tr><td>{case_label}<td>{escape(status)}<td>{score if score is not None else '—'}"
            f"<td>{escape(source)}<td>{escape(reason)}</tr>"
        )
    lines.append("</tbody></table>")
    with (report / "scores.csv").open("w", newline="", encoding="utf-8-sig") as stream:
        writer = csv.writer(stream)
        writer.writerow(
            ["case_id", "title", "score", "status", "source_batch", "reason"]
        )
        writer.writerows(
            (k, csv_text(t), s, x, b, csv_text(r)) for k, t, s, x, b, r in rows
        )
    index = report / "index.html"
    index.write_text(make_page("工作流评测", "\n".join(lines)), encoding="utf-8")
    return index, scored
