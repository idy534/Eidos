"""Project Runtime notifications onto the public ``eidos.exec/v1`` events.

Callers of ``eidos exec --output-format stream-json`` depend on these shapes,
not on the Runtime's internal notifications, so Runtime fields may change
without breaking them. Fields are only ever added.
"""
from __future__ import annotations

import json


SCHEMA = "eidos.exec/v1"
OUTPUT_LIMIT = 4_000
DIFF_LIMIT = 64 * 1024
_ARGUMENT_HINTS = ("path", "paths", "query", "pattern", "url", "name", "command", "taskName", "message")


def parse_json_object(text: object) -> dict[str, object]:
    if not isinstance(text, str) or not text:
        return {}
    try:
        value = json.loads(text)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + f"\n…（已截断，共 {len(text)} 字符）"


def tool_arguments(item: dict[str, object]) -> dict[str, object]:
    call = item.get("toolCall")
    return parse_json_object(call.get("argumentsJson")) if isinstance(call, dict) else {}


def tool_result(item: dict[str, object]) -> dict[str, object]:
    call = item.get("toolCall")
    return parse_json_object(call.get("resultJson")) if isinstance(call, dict) else {}


def tool_name(item: dict[str, object]) -> str:
    call = item.get("toolCall")
    name = call.get("toolName") if isinstance(call, dict) else None
    return name if isinstance(name, str) else str(item.get("kind", "tool"))


def diff_stats(diff: str) -> tuple[int, int]:
    added = removed = 0
    for line in diff.splitlines():
        if line.startswith("+") and not line.startswith("+++"):
            added += 1
        elif line.startswith("-") and not line.startswith("---"):
            removed += 1
    return added, removed


def item_diff(item: dict[str, object]) -> str:
    call = item.get("toolCall")
    diff = call.get("changeDiff") if isinstance(call, dict) else None
    return diff if isinstance(diff, str) else ""


def changed_paths(item: dict[str, object]) -> list[str]:
    """Workspace paths an item changed, as the Runtime reported them."""
    data = tool_result(item).get("data")
    if not isinstance(data, dict):
        return []
    paths: list[str] = []
    changes = data.get("changes")
    if isinstance(changes, list):
        for change in changes:
            if isinstance(change, dict):
                for key in ("path", "moveTo"):
                    value = change.get(key)
                    if isinstance(value, str):
                        paths.append(value)
    for key in ("created", "modified", "deleted"):
        values = data.get(key)
        if isinstance(values, list):
            paths.extend(value for value in values if isinstance(value, str))
    return list(dict.fromkeys(paths))


def project_item(item: dict[str, object]) -> dict[str, object]:
    kind = str(item.get("kind", ""))
    projected: dict[str, object] = {"id": item.get("id"), "kind": kind, "status": item.get("status")}
    content = item.get("content")
    if kind in {"user_message", "assistant_message"}:
        projected["text"] = content if isinstance(content, str) else ""
        return projected
    arguments = tool_arguments(item)
    result = tool_result(item)
    data = result.get("data") if isinstance(result.get("data"), dict) else {}
    tool: dict[str, object] = {"name": tool_name(item)}
    if isinstance(result.get("outcome"), str):
        tool["outcome"] = result["outcome"]
    if isinstance(result.get("summary"), str):
        tool["summary"] = result["summary"]
    if kind == "command_execution":
        if isinstance(arguments.get("command"), str):
            tool["command"] = arguments["command"]
        if isinstance(data.get("exitCode"), int):
            tool["exitCode"] = data["exitCode"]
        if isinstance(content, str) and content:
            tool["output"] = _clip(content, OUTPUT_LIMIT)
    elif kind == "file_change":
        diff = item_diff(item)
        if diff:
            tool["diff"] = _clip(diff, DIFF_LIMIT)
    else:
        hints = {key: arguments[key] for key in _ARGUMENT_HINTS if isinstance(arguments.get(key), (str, list))}
        if hints:
            tool["arguments"] = hints
    files = changed_paths(item)
    if files:
        tool["files"] = files
    projected["tool"] = tool
    return projected


def describe_item(item: dict[str, object]) -> str:
    """One human line for a tool item."""
    kind = item.get("kind")
    status = item.get("status")
    arguments = tool_arguments(item)
    result = tool_result(item)
    data = result.get("data") if isinstance(result.get("data"), dict) else {}
    if kind == "command_execution":
        intent = arguments.get("display_intent")
        command = arguments.get("command") if isinstance(arguments.get("command"), str) else ""
        line = f"$ {command.splitlines()[0] if command else ''}"
        if isinstance(intent, str) and intent:
            line = f"{line}    # {intent}"
        exit_code = data.get("exitCode")
        if isinstance(exit_code, int) and exit_code != 0:
            line += f"  → 退出码 {exit_code}"
    elif kind == "file_change":
        paths = changed_paths(item) or ([arguments["path"]] if isinstance(arguments.get("path"), str) else [])
        added, removed = diff_stats(item_diff(item))
        line = f"✎ {', '.join(paths) or '文件改动'}"
        if added or removed:
            line += f"  (+{added} −{removed})"
    else:
        name = tool_name(item)
        hint = next((arguments[key] for key in _ARGUMENT_HINTS if isinstance(arguments.get(key), str)), "")
        line = f"• {name}" + (f" {str(hint).splitlines()[0][:120]}" if hint else "")
    if status == "failed":
        summary = result.get("summary")
        line += f"  ✗ {summary}" if isinstance(summary, str) and summary else "  ✗ 失败"
    elif status == "declined":
        line += "  ✗ 已拒绝"
    elif status == "canceled":
        line += "  ✗ 已取消"
    return line


APPROVAL_FIELDS = (
    "kind", "summary", "command", "cwd", "path", "reason", "networkEnabled",
    "requiresHumanConfirmation", "riskWarning", "reviewFallback", "toolName",
)


def project_approval(request_id: str, params: dict[str, object]) -> dict[str, object]:
    projected: dict[str, object] = {"approvalId": request_id}
    for key in APPROVAL_FIELDS:
        value = params.get(key)
        if isinstance(value, (str, bool, int)):
            projected[key] = value
    diff = params.get("diff")
    if isinstance(diff, str) and diff:
        projected["diff"] = _clip(diff, DIFF_LIMIT)
    return projected


def describe_approval(params: dict[str, object]) -> list[str]:
    """Human lines for an approval request, most important first."""
    lines = [str(params.get("summary") or "需要审批")]
    command = params.get("command")
    if isinstance(command, str) and command:
        lines.append(f"$ {command}")
    for key, label in (("path", "文件"), ("cwd", "目录"), ("reason", "理由")):
        value = params.get(key)
        if isinstance(value, str) and value and value != ".":
            lines.append(f"{label}：{value}")
    if params.get("networkEnabled") is True:
        lines.append("需要网络访问")
    warning = params.get("riskWarning")
    if isinstance(warning, str) and warning:
        lines.append(f"风险：{warning}")
    return lines


def project_questions(request: dict[str, object]) -> list[dict[str, object]]:
    questions = request.get("questions")
    if not isinstance(questions, list):
        return []
    projected = []
    for question in questions:
        if not isinstance(question, dict):
            continue
        options = question.get("options") if isinstance(question.get("options"), list) else []
        projected.append({
            "id": question.get("id"),
            "question": question.get("question"),
            "type": question.get("type", "single_select"),
            "options": [{"id": option.get("id"), "label": option.get("label")}
                        for option in options if isinstance(option, dict)],
            **({"recommendedOptionId": question["recommendedOptionId"]}
               if isinstance(question.get("recommendedOptionId"), str) else {}),
        })
    return projected
