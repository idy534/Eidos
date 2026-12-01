from __future__ import annotations

from collections.abc import Collection, Sequence
from dataclasses import dataclass
from pathlib import Path
import unicodedata

COMMIT_MESSAGE_PATCH_PREVIEW_CHARS = 24_000
COMMIT_MESSAGE_MAX_CHARS = 4_000
_BINARY_PATCH_MARKER = "GIT binary patch"


@dataclass(frozen=True, slots=True)
class CommitMessageDraft:
    """The bounded description of a pending commit that a model may summarize."""

    paths: tuple[str, ...]
    untracked_paths: frozenset[str]
    patch: str
    truncated: bool


def describe_draft_files(draft: CommitMessageDraft, *, limit: int = 200) -> str:
    """List changed paths with an ``A`` (new) or ``M`` (changed) marker."""

    lines = [
        f"{'A' if path in draft.untracked_paths else 'M'} {path}"
        for path in draft.paths[:limit]
    ]
    if len(draft.paths) > limit:
        lines.append(f"... and {len(draft.paths) - limit} more files")
    return "\n".join(lines)


def commit_patch_preview(
    patch: str, *, limit: int = COMMIT_MESSAGE_PATCH_PREVIEW_CHARS
) -> tuple[str, bool]:
    """Drop binary payloads and clip a patch to whole lines within ``limit``."""

    lines: list[str] = []
    skipping_binary = False
    for line in patch.splitlines():
        if skipping_binary:
            if not line.startswith("diff --git "):
                continue
            skipping_binary = False
        if line == _BINARY_PATCH_MARKER:
            lines.append("Binary file changed")
            skipping_binary = True
            continue
        lines.append(line)
    text = "\n".join(lines)
    if len(text) <= limit:
        return text, False
    clipped = text[:limit]
    newline = clipped.rfind("\n")
    return (clipped[:newline] if newline > 0 else clipped), True


def clean_commit_message(value: str) -> str:
    """Normalize model output into a plain commit message, or ``""`` if unusable."""

    text = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    if text.startswith("```"):
        lines = text.split("\n")
        closing = next(
            (index for index in range(len(lines) - 1, 0, -1) if lines[index].strip() == "```"),
            None,
        )
        text = "\n".join(lines[1:closing]).strip()
    text = "".join(
        character
        for character in text
        if character in "\n\t" or not unicodedata.category(character).startswith("C")
    )
    lines = [line.rstrip() for line in text.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    if not lines:
        return ""
    subject = lines[0].strip().strip("\"'`“”‘’").strip()
    if not subject:
        return ""
    body: list[str] = []
    for line in lines[1:]:
        if not line and (not body or not body[-1]):
            continue
        body.append(line)
    while body and not body[-1]:
        body.pop()
    message = subject if not body else f"{subject}\n\n" + "\n".join(body)
    return message[:COMMIT_MESSAGE_MAX_CHARS].rstrip()


def suggest_commit_message(
    paths: Sequence[str],
    *,
    stat_summary: str,
    untracked_paths: Collection[str],
) -> str:
    """Build a deterministic Conventional Commit message from changed Git paths."""

    untracked_set = set(untracked_paths)
    lowered = [path.lower() for path in paths]
    if all(
        path.endswith((".md", ".mdx", ".rst", ".txt")) or path.startswith("docs/")
        for path in lowered
    ):
        kind = "docs"
    elif all(
        "test" in path or path.endswith(("_test.py", ".test.ts", ".test.tsx", ".spec.ts"))
        for path in lowered
    ):
        kind = "test"
    elif all(path.endswith((".css", ".scss")) for path in lowered):
        kind = "style"
    elif len(paths) > 0 and all(path in untracked_set for path in paths):
        kind = "feat"
    elif any("fix" in path for path in lowered):
        kind = "fix"
    elif any("refactor" in path for path in lowered):
        kind = "refactor"
    else:
        kind = (
            "chore"
            if all(
                Path(p).name in {"package.json", "pnpm-lock.yaml", "pyproject.toml", "uv.lock"}
                for p in lowered
            )
            else "feat"
        )

    top_dirs = [Path(p).parts[0] for p in paths if len(Path(p).parts) > 1]
    scope = top_dirs[0] if len(set(top_dirs)) == 1 and top_dirs[0] not in {".", ""} else None
    header_prefix = f"{kind}({scope})" if scope else kind

    if len(paths) == 1:
        name = Path(paths[0]).name
        action = "add" if paths[0] in untracked_set else "update"
        subject = f"{header_prefix}: {action} {name}"
    else:
        basenames = [Path(p).name for p in paths[:2]]
        suffix = f" and {len(paths) - 2} more" if len(paths) > 2 else ""
        subject = f"{header_prefix}: update {', '.join(basenames)}{suffix}"
    if len(subject) > 72:
        subject = subject[:69].rstrip() + "..."
    if len(paths) <= 1 and not stat_summary.strip():
        return subject
    bullets = "\n".join(f"- {path}" for path in paths[:6])
    extra = f"\n- ... and {len(paths) - 6} more files" if len(paths) > 6 else ""
    return f"{subject}\n\n{bullets}{extra}"
