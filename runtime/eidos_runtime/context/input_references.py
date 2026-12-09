"""Model-facing mentions derived from persisted input references."""
from __future__ import annotations

import re
from collections.abc import Sequence

from eidos_runtime.domain.input_reference import InputReference


_INLINE_KINDS = frozenset({"skill", "agent", "mcp", "plugin", "history"})
# Composer reference markup, for example ``[$ppt-master](ref:3c32c73a4ab1)``.
INLINE_REFERENCE_TOKEN = re.compile(r"\[([^\[\]\r\n]+)\]\(ref:([A-Za-z0-9_-]{1,64})\)")


def inline_reference_mention(reference: InputReference) -> str | None:
    if reference.kind not in _INLINE_KINDS:
        return None
    label = reference.label.replace("[", "［").replace("]", "］")
    label = re.sub(r"[\r\n]+", " ", label).strip() or reference.kind
    return ("$" if reference.kind == "skill" else "@") + label


def project_input_mentions(text: str, references: Sequence[InputReference]) -> str:
    """Replace only uniquely bound inline markers; leave literal user text intact.

    The editor accepts full IDs or prefixes of at least eight characters. Resolve
    against this message's references, never another message or a global catalog.
    Labels come from the saved reference rather than the marker's display text.
    """
    inline = {
        reference.id: reference for reference in references
        if reference.kind in _INLINE_KINDS
    }
    if not inline:
        return text

    def replace(match: re.Match[str]) -> str:
        identifier = match[2]
        matches = [
            reference for key, reference in inline.items()
            if key == identifier or (len(identifier) >= 8 and key.startswith(identifier))
        ]
        if len(matches) != 1:
            return match[0]
        return inline_reference_mention(matches[0]) or match[0]

    return INLINE_REFERENCE_TOKEN.sub(replace, text)


PASTED_TEXT_PREVIEW_LINES = 20
PASTED_TEXT_PREVIEW_BYTES = 2 * 1024
PASTED_TEXT_INLINE_MAX_TOKENS = 20_000


def pasted_text_inline_limit(context_window_tokens: int, max_output_tokens: int) -> int:
    """Shared budget for showing pasted texts in full in their own Run."""
    usable = max(0, context_window_tokens - max_output_tokens)
    return min(PASTED_TEXT_INLINE_MAX_TOKENS, usable // 4)


def historical_session_excerpt_body(session_id: str, *, item_id: str, index: int) -> str:
    """Stand-in for messages copied from another Session in an earlier turn.

    They are not repeated: a past request beside the current one can be taken
    as the task to resume.
    """
    return (
        "Messages from another Eidos Session were attached in an earlier turn; they are not repeated here. "
        f"Page the saved excerpt with read_tool_output(callId='{item_id}', stream='context', reference={index}), "
        f"or read that Session with read_session(sessionId=\"{session_id}\")."
    )


def pasted_text_body(text: str, *, item_id: str, index: int, historical: bool) -> str:
    """Bounded stand-in for a pasted text that is not shown in full.

    The saved text stays whole; the model pages it by message item and
    reference position, never by a content hash.
    """
    lines = text.splitlines()
    preview = "\n".join(lines[:PASTED_TEXT_PREVIEW_LINES])
    encoded = preview.encode("utf-8")
    shortened = len(lines) > PASTED_TEXT_PREVIEW_LINES or len(encoded) > PASTED_TEXT_PREVIEW_BYTES
    if len(encoded) > PASTED_TEXT_PREVIEW_BYTES:
        preview = encoded[:PASTED_TEXT_PREVIEW_BYTES].decode("utf-8", errors="ignore")
    reason = (
        "It was attached in an earlier turn; only a preview is included here."
        if historical else
        "It is larger than this request's remaining inline budget."
    )
    return (
        f"Pasted text: {len(lines)} lines, {len(text.encode('utf-8'))} bytes. {reason} "
        f"Page the saved text with read_tool_output(callId='{item_id}', stream='context', reference={index}).\n"
        f"Preview:\n{preview}" + ("\n…" if shortened else "")
    )
