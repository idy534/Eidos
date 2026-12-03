"""Project persisted Runtime evidence for data-only scoring and reports."""

import json
from dataclasses import dataclass

from .fixture_server import TOOL_PREFIX
from .suite import read_bytes, read_json, save_json


@dataclass(frozen=True)
class Outcome:
    evidence: dict
    error: str | None


def excerpt(value, limit=12000):
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if len(encoded) <= limit:
        return value
    return {"preview": encoded[:limit], "truncated": True}


def collect(directory):
    capture = read_json(directory / "runtime.json")
    run = capture["record"]
    state = run.get("run") or {}
    if capture["incomplete"] or not capture["credentials"]["passed"]:
        return Outcome({}, "incomplete_evidence")
    worker = run.get("workerExit") or {}
    if run.get("exitCode") != 0 or worker.get("code") != 0 or worker.get("residual"):
        return Outcome({}, "incomplete_shutdown")
    problem = (
        run.get("failureCode")
        or run.get("cancelReason")
        or (state.get("termination") or {}).get("reason")
    )
    if not (directory / "items.json").is_file():
        return Outcome({}, problem or "missing_items")
    run_id = run["runId"]
    arguments = {
        row["id"]: json.loads(row["arguments_json"])
        for row in read_json(directory / "trajectory.json")["toolCalls"]
        if row["run_id"] == run_id
    }
    timeline = []
    answer = ""
    for item in read_json(directory / "items.json"):
        if item.get("runId") != run_id:
            continue
        if (
            item["kind"] == "assistant_message"
            and item["status"] == "completed"
            and item.get("content")
        ):
            answer = item["content"]
            timeline.append({"kind": "answer", "text": answer})
        if not (call := item.get("toolCall")):
            continue
        name = call["toolName"].removeprefix(TOOL_PREFIX)
        payload = call.get("resultJson")
        if call.get("resultHash"):
            call_id = call["id"]
            if not all(ch.isalnum() or ch in "_-" for ch in call_id):
                raise ValueError("工具结果编号无效")
            payload = read_bytes(directory / "artifacts" / f"{call_id}-result.txt")
        result = json.loads(payload or "{}")
        entry = {
            "kind": "tool",
            "name": name,
            "status": call["status"],
            "arguments": excerpt(arguments[call["id"]]),
            "code": result.get("code"),
            "outcome": result.get("outcome"),
            "data": excerpt(result.get("data")),
        }
        timeline.append(entry)
    evidence = {
        "runId": run_id,
        "model": run.get("model", {}).get("name"),
        "status": state.get("status"),
        "answer": answer,
        "timeline": timeline,
        "seconds": run.get("phases", {}).get("agentMs", 0) / 1000,
    }
    save_json(directory / "workflow-trace.json", evidence)
    return Outcome(
        evidence,
        (problem or state.get("status") or "run_incomplete")
        if state.get("status") != "succeeded"
        else None,
    )
