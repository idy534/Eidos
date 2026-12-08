"""Parser and matcher for the Codex apply_patch text format.

This module only understands the patch language and applies an update to text
already supplied by its caller. Workspace path checks, CAS checks, sandbox
permissions, and durable file commits remain the responsibility of the
workspace mutation layer.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Callable, NoReturn

from lark import Lark, Token, Tree
from lark.exceptions import LarkError, UnexpectedInput
from rapidfuzz import fuzz

from eidos_runtime.file_limits import MAX_PATCH_BYTES

BEGIN_PATCH = "*** Begin Patch"
END_PATCH = "*** End Patch"
ADD_FILE = "*** Add File:"
UPDATE_FILE = "*** Update File:"
DELETE_FILE = "*** Delete File:"
MOVE_TO = "*** Move to:"
END_OF_FILE = "*** End of File"

_PATCH_PARSER = Lark.open(
    str(Path(__file__).with_name("apply_patch.lark")),
    parser="lalr",
    maybe_placeholders=False,
    propagate_positions=True,
)


@dataclass
class PatchError(ValueError):
    """An actionable parser or update-matching error."""

    code: str
    message: str
    line_number: int | None = None
    target_path: str | None = None
    hint: str | None = None

    def __post_init__(self) -> None:
        ValueError.__init__(self, self.message)

    def __str__(self) -> str:
        return self.message


def format_patch_error(error: PatchError) -> str:
    """Keep parser diagnostics identical at preflight and Prepare boundaries."""
    if error.code == "patch_format_error":
        location = f" at line {error.line_number}" if error.line_number else ""
        target = f" for {error.target_path}" if error.target_path else ""
        summary = f"Patch format error{location}{target}: {error.message}"
    else:
        summary = error.message
    if error.code in {"patch_format_error", "patch_context_mismatch"}:
        recovery = (
            "Correct the Patch markers and line prefixes, then resubmit."
            if error.code == "patch_format_error" else
            "Read the current target lines and correct the Patch context."
        )
        summary += f" No files were changed by this call. {recovery}"
    if error.hint:
        summary += f"\n{error.hint}"
    return summary


@dataclass(frozen=True, slots=True)
class AddFile:
    path: str
    content: str

    @property
    def contents(self) -> str:
        return self.content

    @property
    def kind(self) -> str:
        return "add"


@dataclass(frozen=True, slots=True)
class DeleteFile:
    path: str

    @property
    def kind(self) -> str:
        return "delete"


@dataclass(frozen=True, slots=True)
class UpdateFileChunk:
    """One context-matched replacement within an Update File action."""

    context: str | None
    old_lines: tuple[str, ...]
    new_lines: tuple[str, ...]
    is_end_of_file: bool = False
    line_number: int | None = None


@dataclass(frozen=True, slots=True)
class UpdateFile:
    path: str
    chunks: tuple[UpdateFileChunk, ...]
    move_to: str | None = None
    line_number: int | None = None

    @property
    def move_path(self) -> str | None:
        return self.move_to

    @property
    def kind(self) -> str:
        return "update"


def parse_patch(text: str) -> list[AddFile | UpdateFile | DeleteFile]:
    """Parse a complete Codex patch into ordered file actions.

    The Lark grammar is the syntax authority. This function only normalizes
    transport line endings, maps syntax failures to the product error type,
    and converts the parse tree into the existing domain actions.
    """

    if not isinstance(text, str):
        raise PatchError("patch_format_error", "Patch must be text")
    try:
        input_bytes = len(text.encode("utf-8"))
    except UnicodeEncodeError:
        raise PatchError("invalid_utf8", "Patch must be valid UTF-8") from None
    if input_bytes > MAX_PATCH_BYTES:
        raise PatchError("patch_too_large", f"Patch exceeds the {MAX_PATCH_BYTES}-byte input budget")
    normalized = _normalize_patch_text(text)
    _reject_control_characters(normalized)
    try:
        tree = _PATCH_PARSER.parse(normalized)
    except UnexpectedInput as error:
        _raise_lark_format_error(normalized, error)
    except LarkError:
        # Keep parser implementation details, including grammar internals and
        # stack traces, out of the stable ToolResult surface.
        _format_error("Patch format error", _line_count(normalized))
    return _actions_from_tree(tree)


def patch_grammar() -> str:
    """Return the grammar used by both native custom tools and the parser."""

    return Path(__file__).with_name("apply_patch.lark").read_text(encoding="utf-8")


_FENCE_OPEN_RE = re.compile(r"^```[a-zA-Z0-9_-]*$")


def _normalize_patch_text(text: str) -> str:
    if not isinstance(text, str):
        raise PatchError("patch_format_error", "Patch must be text")
    normalized = _normalize_line_endings(text)
    lines = normalized.split("\n")
    # Codex trims the transport wrapper before parsing. Remove only blank
    # wrapper lines here. A global ``strip`` would remove the leading space
    # from a valid update context line such as `` *** End Patch``.
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()

    # Strip a single outer Markdown code fence pair produced by non-grammar models.
    if (
        len(lines) >= 2
        and _FENCE_OPEN_RE.match(lines[0].strip())
        and lines[-1].strip() == "```"
    ):
        lines = lines[1:-1]
        while lines and not lines[0].strip():
            lines.pop(0)
        while lines and not lines[-1].strip():
            lines.pop()

    # Only the two boundary markers are wrapper syntax without payload. Keep
    # all internal lines byte-for-byte after newline normalization so a path
    # such as ``a `` is not silently changed to ``a``.
    if lines and lines[-1].strip() == END_PATCH:
        lines[-1] = END_PATCH
    if lines and lines[0].strip() == BEGIN_PATCH:
        lines[0] = BEGIN_PATCH
    elif (
        len(lines) >= 2
        and lines[0].strip() == "*** Patch"
        and lines[-1] == END_PATCH
    ):
        lines[0] = BEGIN_PATCH

    if len(lines) >= 2 and lines[0] == BEGIN_PATCH:
        lines = _normalize_hunk_lines(lines)
    return "\n".join(lines)


def _normalize_hunk_lines(lines: list[str]) -> list[str]:
    """Conservatively normalize harmless non-grammar slips without shifting line numbers."""
    result = list(lines)
    mode: str | None = None
    in_update_change = False
    for idx in range(1, len(result)):
        line = result[idx]
        if line == END_PATCH:
            mode = None
            in_update_change = False
            continue
        if line.startswith(ADD_FILE):
            mode = "add"
            in_update_change = False
            continue
        if line.startswith(UPDATE_FILE):
            mode = "update"
            in_update_change = False
            continue
        if line.startswith(DELETE_FILE):
            mode = "delete"
            in_update_change = False
            continue
        if mode == "add":
            # A bare blank line inside Add File is unambiguously an empty added line.
            if line == "":
                result[idx] = "+"
            continue
        if mode == "update":
            if not in_update_change and line.startswith(MOVE_TO):
                continue
            if line.startswith("@@"):
                # Everything after `@@ ` is literal Codex context, even if it looks like a diff range.
                in_update_change = True
                continue
            if line == "":
                next_line = result[idx + 1] if idx + 1 < len(result) else ""
                if in_update_change or (
                    next_line != ""
                    and not next_line.startswith(MOVE_TO)
                    and (
                        next_line[0] in {" ", "+", "-"}
                        or next_line.startswith("@@")
                        or next_line == END_OF_FILE
                    )
                ):
                    in_update_change = True
                    result[idx] = " "
                continue
            if line and line[0] in {" ", "+", "-"}:
                in_update_change = True
    return result


def _normalize_line_endings(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _reject_control_characters(text: str) -> None:
    for line_number, line in enumerate(text.split("\n"), start=1):
        if any(ord(character) < 32 and character != "\t" for character in line):
            _format_error(
                "Patch contains an unsupported control character",
                line_number,
            )


def _actions_from_tree(
    tree: Tree,
) -> list[AddFile | UpdateFile | DeleteFile]:
    actions: list[AddFile | UpdateFile | DeleteFile] = []
    for hunk in (
        child
        for child in tree.children
        if isinstance(child, Tree) and child.data == "hunk"
    ):
        if not hunk.children or not isinstance(hunk.children[0], Tree):
            _format_error("Patch contains an invalid file hunk", _node_line(hunk))
        action_node = hunk.children[0]
        if action_node.data == "add_hunk":
            actions.append(_add_action_from_tree(action_node))
        elif action_node.data == "delete_hunk":
            actions.append(_delete_action_from_tree(action_node))
        elif action_node.data == "update_hunk":
            actions.append(_update_action_from_tree(action_node))
        else:
            _format_error("Patch contains an invalid file hunk", _node_line(hunk))
    if not actions:
        _format_error(
            "Patch must contain at least one file hunk",
            _line_count_from_tree(tree),
        )
    return actions


def _add_action_from_tree(node: Tree) -> AddFile:
    path = _tree_filename(node)
    content = "".join(
        f"{_tree_token(line, 'ADD_TEXT', default='')}\n"
        for line in node.children
        if isinstance(line, Tree) and line.data == "line"
    )
    return AddFile(path=path, content=content)


def _delete_action_from_tree(node: Tree) -> DeleteFile:
    return DeleteFile(path=_tree_filename(node))


def _update_action_from_tree(node: Tree) -> UpdateFile:
    path = _tree_filename(node)
    move_node = next(
        (
            child
            for child in node.children
            if isinstance(child, Tree) and child.data == "change_move"
        ),
        None,
    )
    move_to = _tree_filename(move_node) if move_node is not None else None
    change_node = next(
        (
            child
            for child in node.children
            if isinstance(child, Tree) and child.data == "change"
        ),
        None,
    )
    chunks = _chunks_from_tree(change_node, path) if change_node is not None else ()
    if not chunks and move_to is None:
        _format_error(
            f"Update File hunk for path '{path}' is empty; provide an @@ change hunk",
            _node_line(node) + 1,
            path,
        )
    return UpdateFile(
        path=path,
        chunks=chunks,
        move_to=move_to,
        line_number=_node_line(node) + 1,
    )


def _chunks_from_tree(node: Tree, path: str) -> tuple[UpdateFileChunk, ...]:
    chunks: list[UpdateFileChunk] = []
    context: str | None = None
    old_lines: list[str] = []
    new_lines: list[str] = []
    line_number: int | None = None
    is_end_of_file = False

    def finish_chunk() -> None:
        nonlocal context, old_lines, new_lines, line_number, is_end_of_file
        if line_number is None:
            return
        if not old_lines and not new_lines:
            _format_error(
                "Update hunk does not contain any change lines",
                line_number,
                path,
            )
        chunks.append(
            UpdateFileChunk(
                context=context,
                old_lines=tuple(old_lines),
                new_lines=tuple(new_lines),
                is_end_of_file=is_end_of_file,
                line_number=line_number,
            )
        )
        context = None
        old_lines = []
        new_lines = []
        line_number = None
        is_end_of_file = False

    for child in node.children:
        if not isinstance(child, Tree):
            continue
        if child.data == "bare_context" or child.data == "context":
            finish_chunk()
            context = None if child.data == "bare_context" else _tree_token(child, "CONTEXT")
            line_number = _node_line(child)
            continue
        if child.data == "changed_line":
            if line_number is None:
                line_number = _node_line(child)
            prefix = _tree_token(child, "CHANGE_PREFIX")
            value = _tree_token(child, "CHANGE_TEXT", default="")
            if prefix == "+":
                new_lines.append(value)
            elif prefix == "-":
                old_lines.append(value)
            else:
                old_lines.append(value)
                new_lines.append(value)
            continue
        if child.data == "eof_line":
            if line_number is None or (not old_lines and not new_lines):
                _format_error(
                    "'*** End of File' must follow an @@ hunk with change lines",
                    _node_line(child),
                    path,
                )
            if is_end_of_file:
                _format_error(
                    "An update hunk cannot contain more than one '*** End of File' marker",
                    _node_line(child),
                    path,
                )
            is_end_of_file = True
            continue
    finish_chunk()
    return tuple(chunks)


def _tree_filename(node: Tree | None) -> str:
    if node is None:
        _format_error("Patch file hunk is missing a path", 1)
    filename = next(
        (
            child
            for child in node.children
            if isinstance(child, Tree) and child.data == "filename"
        ),
        None,
    )
    if filename is None:
        _format_error("Patch file hunk is missing a path", _node_line(node))
    return _tree_token(filename, "FILENAME")


def _tree_token(node: Tree, token_type: str, *, default: str | None = None) -> str:
    value = next(
        (
            str(child)
            for child in node.children
            if isinstance(child, Token) and child.type == token_type
        ),
        default,
    )
    if value is None:
        if default is not None:
            return default
        _format_error("Patch parse tree is missing a required value", _node_line(node))
    return value


def _node_line(node: Tree) -> int:
    return int(getattr(node.meta, "line", 1) or 1)


def _line_count(tree: str) -> int:
    return max(1, tree.count("\n") + 1)


def _line_count_from_tree(tree: Tree) -> int:
    return _node_line(tree)


def _raise_lark_format_error(text: str, error: UnexpectedInput) -> NoReturn:
    lines = text.split("\n")
    line_number = int(getattr(error, "line", None) or len(lines) or 1)
    first_line = lines[0].strip() if lines else ""
    if first_line != BEGIN_PATCH:
        _format_error(
            "The first line of the patch must be '*** Begin Patch'",
            1,
        )

    token = getattr(error, "token", None)
    if getattr(token, "type", None) == "$END":
        _format_error(
            "The last line of the patch must be '*** End Patch'",
            line_number,
        )

    end_line = next(
        (
            index
            for index, line in enumerate(lines, start=1)
            if line.strip() == END_PATCH
        ),
        None,
    )
    if end_line is not None and line_number > end_line:
        _format_error(
            "Unexpected content after '*** End Patch'",
            line_number,
        )

    if (
        end_line is not None
        and line_number == end_line
        and not any(
            line.strip().startswith(marker)
            for line in lines[1 : end_line - 1]
            for marker in (ADD_FILE, UPDATE_FILE, DELETE_FILE)
        )
    ):
        _format_error("Patch must contain at least one file hunk", end_line)

    target_path, marker = _target_before_line(lines, line_number)
    if marker == ADD_FILE:
        message = (
            "Add File content must start with '+'; the next file hunk or "
            "End Patch may follow after the content"
        )
    elif marker == UPDATE_FILE:
        current_line = (
            lines[line_number - 1].strip() if line_number <= len(lines) else ""
        )
        if current_line.startswith(MOVE_TO):
            message = "Move to must appear immediately after Update File and only once"
        elif current_line == END_OF_FILE:
            if any(line.strip() == END_OF_FILE for line in lines[: line_number - 1]):
                message = (
                    "An update hunk cannot contain more than one "
                    "'*** End of File' marker"
                )
            else:
                message = "'*** End of File' must follow an @@ hunk with change lines"
        else:
            message = (
                "Invalid update hunk line; every change line must start with ' ', '+' or '-'"
            )
    elif marker == DELETE_FILE:
        message = "Delete File must not contain content"
    else:
        message = (
            "Expected a file hunk header ('*** Add File: path', "
            "'*** Update File: path', or '*** Delete File: path') "
            "or '*** End Patch'"
        )
    _format_error(message, line_number, target_path)


def _target_before_line(
    lines: list[str], line_number: int
) -> tuple[str | None, str | None]:
    for line in reversed(lines[: max(0, line_number - 1)]):
        stripped = line.strip()
        for marker in (ADD_FILE, UPDATE_FILE, DELETE_FILE):
            if stripped.startswith(marker):
                path = stripped[len(marker) :].strip()
                return (path or None), marker
    return None, None


def apply_update(original: str, action: UpdateFile) -> str:
    """Apply one parsed update action using forward-first matching with unique fallback.

    Matching prefers forward-only positions against the original file lines,
    falling back to a whole-file unique, non-overlapping match when chunks are
    submitted out of line order. Replacements are applied from the end toward
    the beginning so earlier edits do not shift later offsets. Files produced
    by this function end with the source's first observed newline style.
    """

    if not isinstance(action, UpdateFile):
        raise PatchError(
            "patch_format_error",
            "apply_update requires an UpdateFile action",
            target_path=getattr(action, "path", None),
        )

    original_lines, newline, had_final_newline = _split_content_lines(original)
    if not action.chunks:
        return original
    replacements: list[tuple[int, int, int, tuple[str, ...]]] = []
    search_start = 0

    for order_index, chunk in enumerate(action.chunks):
        chunk_search_start = search_start
        if chunk.context is not None:
            context_match, context_reason = _find_line_sequence_tiered(
                original_lines,
                (chunk.context,),
                chunk_search_start,
            )
            if (
                context_match is None
                and context_reason != "ambiguous"
                and chunk_search_start > 0
            ):
                fallback_context, fallback_reason = _find_unique_line_sequence(
                    original_lines, (chunk.context,),
                )
                if fallback_context is not None:
                    context_match = fallback_context
                    context_reason = None
                elif fallback_reason == "ambiguous":
                    context_reason = "ambiguous"
            if context_match is None:
                detail = (
                    "Multiple tolerant matches found; include more surrounding context."
                    if context_reason == "ambiguous"
                    else None
                )
                snippet = _nearby_snippet(original_lines, (chunk.context,), chunk_search_start)
                hint = "\n".join(part for part in (detail, snippet) if part) or None
                raise PatchError(
                    "patch_context_mismatch",
                    f"Failed to find context '{chunk.context}' in {action.path}",
                    line_number=chunk.line_number or action.line_number,
                    target_path=action.path,
                    hint=hint,
                )
            chunk_search_start = context_match + 1

        if chunk.old_lines:
            match, reason = _find_line_sequence_tiered(
                original_lines,
                chunk.old_lines,
                chunk_search_start,
                require_end=chunk.is_end_of_file,
            )
            if (
                match is not None
                and _overlaps_existing(match, len(chunk.old_lines), replacements)
            ):
                match = None
                reason = "not_found"
            if (
                match is None
                and reason != "ambiguous"
                and chunk.context is None
                and chunk_search_start > 0
            ):
                fallback_match, fallback_reason = _find_unique_line_sequence(
                    original_lines,
                    chunk.old_lines,
                    require_end=chunk.is_end_of_file,
                )
                if fallback_match is not None and not _overlaps_existing(
                    fallback_match, len(chunk.old_lines), replacements
                ):
                    match = fallback_match
                    reason = None
                elif fallback_reason == "ambiguous":
                    reason = "ambiguous"
            if match is None:
                expected = "\n".join(chunk.old_lines)
                detail = (
                    "Multiple tolerant matches found; include more surrounding context."
                    if reason == "ambiguous"
                    else None
                )
                snippet = _nearby_snippet(original_lines, chunk.old_lines, chunk_search_start)
                hint = "\n".join(part for part in (detail, snippet) if part) or None
                raise PatchError(
                    "patch_context_mismatch",
                    f"Failed to find expected lines in {action.path}:\n{expected}",
                    line_number=chunk.line_number or action.line_number,
                    target_path=action.path,
                    hint=hint,
                )
            replacements.append((match, order_index, len(chunk.old_lines), chunk.new_lines))
            search_start = match + len(chunk.old_lines)
            continue

        # Codex treats an addition-only chunk as an append operation. A context
        # header still validates the named context but does not make this an
        # in-place replacement.
        replacements.append((len(original_lines), order_index, 0, chunk.new_lines))

    updated_lines = list(original_lines)
    for start, _order_index, old_length, new_lines in sorted(
        replacements, key=lambda item: (item[0], item[1]), reverse=True
    ):
        updated_lines[start : start + old_length] = new_lines
    if not updated_lines:
        return ""
    return newline.join(updated_lines) + (newline if had_final_newline else "")


def _split_content_lines(content: str) -> tuple[list[str], str, bool]:
    pieces = content.splitlines(keepends=True)
    if not pieces:
        return [], "\n", False

    values: list[str] = []
    newline = "\n"
    found_newline = False
    for piece in pieces:
        if piece.endswith("\r\n"):
            values.append(piece[:-2])
            if not found_newline:
                newline = "\r\n"
                found_newline = True
        elif piece.endswith("\n") or piece.endswith("\r"):
            values.append(piece[:-1])
            if not found_newline:
                newline = piece[-1]
                found_newline = True
        else:
            values.append(piece)
    had_final_newline = pieces[-1].endswith(("\r\n", "\n", "\r"))
    return values, newline, had_final_newline


_UNICODE_PUNCTUATION_MAP = str.maketrans({
    "\u2018": "'",
    "\u2019": "'",
    "\u201a": "'",
    "\u201b": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u201e": '"',
    "\u201f": '"',
    "\u2010": "-",
    "\u2011": "-",
    "\u2012": "-",
    "\u2013": "-",
    "\u2014": "-",
    "\u2015": "-",
    "\u2212": "-",
    "\u00a0": " ",
    "\u2002": " ",
    "\u2003": " ",
    "\u2004": " ",
    "\u2005": " ",
    "\u2006": " ",
    "\u2007": " ",
    "\u2008": " ",
    "\u2009": " ",
    "\u200a": " ",
    "\u202f": " ",
    "\u205f": " ",
    "\u3000": " ",
})


def _normalize_unicode_line(line: str) -> str:
    return line.translate(_UNICODE_PUNCTUATION_MAP).strip()


def _find_line_sequence_tiered(
    source: list[str],
    pattern: tuple[str, ...],
    start: int,
    *,
    require_end: bool = False,
) -> tuple[int | None, str | None]:
    if not pattern:
        return start, None
    if start < 0:
        start = 0
    last_start = len(source) - len(pattern)
    if last_start < start:
        return None, "not_found"

    candidate_range = (
        (last_start,) if require_end else range(start, last_start + 1)
    )
    # Tier 0: exact match preserves first forward-only match behavior.
    for candidate in candidate_range:
        if tuple(source[candidate : candidate + len(pattern)]) == pattern:
            return candidate, None

    # Deterministic tolerant fallbacks (apply ONLY when match is unique).
    normalizers: tuple[Callable[[str], str], ...] = (
        str.rstrip,
        str.strip,
        _normalize_unicode_line,
    )
    for normalize in normalizers:
        norm_pattern = tuple(normalize(line) for line in pattern)
        matches = [
            candidate
            for candidate in candidate_range
            if tuple(normalize(line) for line in source[candidate : candidate + len(pattern)]) == norm_pattern
        ]
        if len(matches) == 1:
            return matches[0], None
        if len(matches) > 1:
            return None, "ambiguous"
    return None, "not_found"


def _overlaps_existing(
    start: int,
    length: int,
    replacements: list[tuple[int, int, int, tuple[str, ...]]],
) -> bool:
    end = start + length
    for existing_start, _order_index, existing_length, _new_lines in replacements:
        existing_end = existing_start + existing_length
        if length == 0 and existing_length == 0:
            if start == existing_start:
                return True
        elif start < existing_end and existing_start < end:
            return True
    return False


def _find_unique_line_sequence(
    source: list[str],
    pattern: tuple[str, ...],
    *,
    require_end: bool = False,
) -> tuple[int | None, str | None]:
    if not pattern:
        return 0, None
    last_start = len(source) - len(pattern)
    if last_start < 0:
        return None, "not_found"
    candidate_range = (
        (last_start,) if require_end else range(0, last_start + 1)
    )
    exact_matches = [
        candidate
        for candidate in candidate_range
        if tuple(source[candidate : candidate + len(pattern)]) == pattern
    ]
    if len(exact_matches) == 1:
        return exact_matches[0], None
    if len(exact_matches) > 1:
        return None, "ambiguous"
    normalizers: tuple[Callable[[str], str], ...] = (
        str.rstrip,
        str.strip,
        _normalize_unicode_line,
    )
    for normalize in normalizers:
        norm_pattern = tuple(normalize(line) for line in pattern)
        matches = [
            candidate
            for candidate in candidate_range
            if tuple(normalize(line) for line in source[candidate : candidate + len(pattern)]) == norm_pattern
        ]
        if len(matches) == 1:
            return matches[0], None
        if len(matches) > 1:
            return None, "ambiguous"
    return None, "not_found"


def _find_line_sequence(
    source: list[str],
    pattern: tuple[str, ...],
    start: int,
    *,
    require_end: bool = False,
) -> int | None:
    match, _reason = _find_line_sequence_tiered(
        source, pattern, start, require_end=require_end
    )
    return match


def _select_anchor_line(pattern: tuple[str, ...]) -> str:
    stripped = [line.strip() for line in pattern if line.strip()]
    if not stripped:
        return ""
    informative = [line for line in stripped if any(ch.isalnum() for ch in line)]
    candidates = informative or stripped
    return max(candidates, key=len)


def _line_similarity(norm_anchor: str, norm_candidate: str) -> float:
    if not norm_anchor or not norm_candidate:
        return 0.0
    if norm_anchor in norm_candidate or norm_candidate in norm_anchor:
        return 95.0
    score = float(fuzz.ratio(norm_anchor, norm_candidate))
    if len(norm_anchor) >= 8 and len(norm_candidate) >= 8:
        score = max(score, float(fuzz.partial_ratio(norm_anchor, norm_candidate)) * 0.92)
    return score


def _excerpt_line(line: str, anchor: str, *, max_chars: int = 320) -> str:
    if len(line) <= max_chars:
        return line
    if anchor:
        probe = anchor[: min(len(anchor), 32)]
        pos = line.find(probe)
        if pos < 0:
            norm_line = _normalize_unicode_line(line)
            norm_probe = _normalize_unicode_line(probe)
            pos = norm_line.find(norm_probe) if norm_probe else -1
        if pos >= 0:
            start = max(0, pos - max_chars // 4)
            end = min(len(line), start + max_chars)
            prefix = "..." if start > 0 else ""
            suffix = "..." if end < len(line) else ""
            return f"{prefix}{line[start:end]}{suffix}"
    return f"{line[: max_chars - 3]}..."


def _nearby_snippet(
    original_lines: list[str],
    pattern: tuple[str, ...],
    search_start: int,
) -> str:
    if not original_lines:
        return ""
    anchor = _select_anchor_line(pattern)
    norm_anchor = _normalize_unicode_line(anchor)
    start_bound = max(0, min(search_start, len(original_lines) - 1))
    best_idx = start_bound
    best_score = -1.0
    if norm_anchor:
        for idx in range(start_bound, len(original_lines)):
            norm_candidate = _normalize_unicode_line(original_lines[idx])
            if not norm_candidate:
                continue
            score = _line_similarity(norm_anchor, norm_candidate)
            if score > best_score:
                best_score = score
                best_idx = idx
        if best_score < 60.0 and start_bound > 0:
            for idx in range(0, start_bound):
                norm_candidate = _normalize_unicode_line(original_lines[idx])
                if not norm_candidate:
                    continue
                score = _line_similarity(norm_anchor, norm_candidate)
                if score > best_score:
                    best_score = score
                    best_idx = idx
        if best_score < 45.0:
            best_idx = start_bound
    window_start = max(0, best_idx - 2)
    window_end = min(len(original_lines), window_start + 8)
    max_total_chars = 1200
    rendered: list[str] = []
    total_chars = 0
    for idx in range(window_start, window_end):
        text = _excerpt_line(original_lines[idx], anchor)
        entry = f"L{idx + 1}: {text}"
        if idx > best_idx and total_chars + len(entry) > max_total_chars and rendered:
            break
        rendered.append(entry)
        total_chars += len(entry) + 1
    if not rendered:
        return ""
    return "Nearby file lines:\n" + "\n".join(rendered)


def _format_error(
    message: str,
    line_number: int,
    target_path: str | None = None,
) -> NoReturn:
    raise PatchError(
        "patch_format_error",
        message,
        line_number=line_number,
        target_path=target_path,
    ) from None


__all__ = [
    "AddFile",
    "DeleteFile",
    "PatchError",
    "UpdateFile",
    "UpdateFileChunk",
    "apply_update",
    "patch_grammar",
    "parse_patch",
]
