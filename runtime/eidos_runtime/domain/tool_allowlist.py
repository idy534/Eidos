"""A Run's optional tool allowlist: the model sees and can call only these tools."""
from __future__ import annotations

from collections.abc import Iterable, Mapping
import re

# Stored in the Run's extension snapshot, so queued, recovered and child Runs keep it.
ALLOWED_TOOLS_KEY = "allowedTools"
MAX_ALLOWED_TOOL_PATTERNS = 128
_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,127}\*?$")


def validate_tool_patterns(patterns: Iterable[str]) -> list[str]:
    """Exact tool names, or a prefix ending in ``*`` such as ``mcp__claw__*``."""
    values = list(dict.fromkeys(patterns))
    if not values or len(values) > MAX_ALLOWED_TOOL_PATTERNS:
        raise ValueError(f"allowedTools needs 1 to {MAX_ALLOWED_TOOL_PATTERNS} entries")
    for value in values:
        if not _PATTERN.fullmatch(value):
            raise ValueError(f"invalid tool pattern: {value[:64]}")
    return values


def allowed_tool_patterns(extension_snapshot: Mapping[str, object] | None) -> tuple[str, ...] | None:
    """The Run's allowlist, or None when every tool is available."""
    value = (extension_snapshot or {}).get(ALLOWED_TOOLS_KEY)
    if value is None:
        return None
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        return ()  # A damaged allowlist fails closed: no tools.
    try:
        return tuple(validate_tool_patterns(value))
    except ValueError:
        return ()


def tool_allowed(name: str, patterns: tuple[str, ...]) -> bool:
    return any(name == pattern or (pattern.endswith("*") and name.startswith(pattern[:-1])) for pattern in patterns)
