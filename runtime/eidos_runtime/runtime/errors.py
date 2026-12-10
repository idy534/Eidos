from __future__ import annotations

import json

from pydantic import BaseModel

from eidos_runtime.file_limits import tool_result_limit, MAX_PATCH_RESULT_BYTES
from eidos_runtime.sandbox.sensitive import SensitiveScanError, SensitiveScanner
from eidos_runtime.tools.workspace import canonical_tool_result


def tool_error(tool_name: str, code: str, summary: str) -> dict[str, object]:
    return {
        "schemaVersion": 1, "toolContractVersion": 1, "toolName": tool_name,
        "outcome": "error", "code": code, "summary": summary, "data": {},
        "sideEffectsMayExist": False, "reconciliationRequired": False,
    }


def tool_result(
    tool_name: str,
    outcome: str,
    code: str,
    summary: str,
    data: dict[str, object] | None = None,
    *,
    data_model: type[BaseModel] | None = None,
    side_effects_may_exist: bool = False,
    reconciliation_required: bool = False,
) -> dict[str, object]:
    return canonical_tool_result(tool_name, {
        "outcome": outcome,
        "code": code,
        "summary": summary,
        "data": data or {},
        "sideEffectsMayExist": side_effects_may_exist,
        "reconciliationRequired": reconciliation_required,
    }, data_model=data_model)


def bounded_tool_result(
    tool_name: str,
    result: dict[str, object],
    *,
    data_model: type[BaseModel] | None = None,
) -> dict[str, object]:
    result = canonical_tool_result(tool_name, result, data_model=data_model)
    encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    if len(encoded) <= max(tool_result_limit(tool_name), MAX_PATCH_RESULT_BYTES):
        return result
    return tool_error(tool_name, "tool_result_too_large", "Tool result exceeded the safe size limit")


def safe_tool_result(
    scanner: SensitiveScanner,
    tool_name: str,
    result: dict[str, object],
    *,
    data_model: type[BaseModel] | None = None,
    scan_output: bool = True,
) -> dict[str, object]:
    if not scan_output:
        return canonical_tool_result(tool_name, result, data_model=data_model)
    # A credential in a tool's output is replaced where it appears, so the rest of the
    # output, and whether the call took effect, still reach the model.
    try:
        scanned = scanner.redact_json(result, max_bytes=max(tool_result_limit(tool_name), len(json.dumps(result, ensure_ascii=False).encode("utf-8"))))
    except SensitiveScanError:
        return tool_error(tool_name, "sensitive_content_rejected", "Tool output was withheld")
    assert isinstance(scanned, dict)
    try:
        return canonical_tool_result(tool_name, scanned, data_model=data_model)
    except ValueError:
        if scanned == result:
            raise
        # A replaced value no longer fits the tool's result contract.
        return tool_error(tool_name, "sensitive_content_rejected", "Tool output was withheld")
