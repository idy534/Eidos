from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from copy import copy
from enum import StrEnum
import hashlib
import json
import math
from pathlib import PurePosixPath, PureWindowsPath
import re
import urllib.parse
from types import UnionType
from typing import Annotated, ClassVar, Literal, Protocol, Union, get_args, get_origin

from pydantic import (
    AliasChoices,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    RootModel,
    StrictBool,
    StrictInt,
    StrictStr,
    ValidationError,
    create_model,
    field_validator,
    model_validator,
)
from pydantic.fields import PydanticUndefined

from eidos_runtime.file_limits import (
    MAX_PATCH_BYTES, MAX_SKILL_CREATE_FILES, MAX_SKILL_CREATE_TOTAL_BYTES,
    MAX_SKILL_FILE_BYTES,
)
from eidos_runtime.domain.browser_result import BUNDLED_BROWSER_TOOL_PREFIX, browser_view, clean_browser_text
from eidos_runtime.domain.todos import TODO_TOOL_NAME
from eidos_runtime.extensions.skill_manifest import skill_document
from eidos_runtime.model.context_projection import without_verification_metadata
from eidos_runtime.memory.tool_projection import MEMORY_TOOL_NAMES, project_memory_tool_result

from eidos_runtime.sandbox.permissions import (
    AdditionalPermissionProfile,
    NetworkPermissions,
    SandboxPermissions,
)


class StrictToolModel(BaseModel):
    model_config = ConfigDict(frozen=True, strict=True, extra="forbid")


LIST_FILES_MAX_DEPTH = 5
LIST_FILES_MAX_ENTRIES = 2_000
SEARCH_TEXT_MAX_RESULTS = 100
SEARCH_TEXT_MAX_INCLUDE_GLOBS = 32


# run_shell waits in the tool call, like a terminal, before a still-running
# PIPE command moves to the background. Most checks finish inside this wait,
# so the model needs no extra turn. A terminal session usually waits for
# input, so it returns sooner.
SHELL_FOREGROUND_WAIT_MS = 120_000
SHELL_TTY_WAIT_MS = 10_000
# Stays well inside the ToolCall deadline.
MAX_SHELL_FOREGROUND_WAIT_MS = 300_000


def _cap_initial_wait(value: object) -> object:
    return min(value, 30_000) if type(value) is int else value


def _cap_shell_foreground_wait(value: object) -> object:
    return min(value, MAX_SHELL_FOREGROUND_WAIT_MS) if type(value) is int else value


def _cap_followup_wait(value: object) -> object:
    return min(value, 60_000) if type(value) is int else value


def _floor_shell_wait(value: object) -> object:
    return max(value, 250) if type(value) is int and value >= 0 else value


def _relative_path(value: str, *, allow_dot: bool = False) -> str:
    if not value or "\x00" in value or "\\" in value:
        raise ValueError("invalid_relative_path")
    if allow_dot and value == ".":
        return value
    path = PurePosixPath(value)
    if path.is_absolute() or value.endswith("/") or any(
        part in {"", ".", ".."} for part in path.parts
    ):
        raise ValueError("invalid_relative_path")
    if len(value.encode("utf-8")) > 512:
        raise ValueError("path_too_large")
    return value


def _read_path(value: str, *, allow_dot: bool = False) -> str:
    if (
        not value
        or "\x00" in value
        or ("\\" in value and not local_files.WINDOWS)
        or any(ord(character) < 32 or ord(character) == 127 for character in value)
    ):
        raise ValueError("invalid_relative_path")
    if allow_dot and value == ".":
        return value
    path = PureWindowsPath(value) if local_files.WINDOWS else PurePosixPath(value)
    if path.anchor and not path.is_absolute():
        raise ValueError("invalid_relative_path")
    parts = path.parts[1:] if path.is_absolute() else path.parts
    if value.endswith("/") or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("invalid_relative_path")
    if not local_files.valid_relative_parts(parts):
        raise ValueError("invalid_relative_path")
    if len(value.encode("utf-8")) > 512:
        raise ValueError("path_too_large")
    return path.as_posix() if local_files.WINDOWS else value


def _utf8_limit(value: str, limit: int, code: str) -> str:
    if len(value.encode("utf-8")) > limit:
        raise ValueError(code)
    return value


class ListFilesInput(StrictToolModel):
    path: StrictStr = Field(
        default=".",
        description='Directory to list. Defaults to ".".',
    )
    maxDepth: StrictInt = Field(
        default=LIST_FILES_MAX_DEPTH,
        ge=1,
        le=LIST_FILES_MAX_DEPTH,
        description="Maximum directory depth to traverse.",
    )
    maxEntries: StrictInt = Field(
        default=LIST_FILES_MAX_ENTRIES,
        ge=1,
        le=LIST_FILES_MAX_ENTRIES,
        description="Maximum number of entries to return.",
    )

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        return _read_path(value, allow_dot=True)


class ReadFileInput(StrictToolModel):
    path: StrictStr = Field(
        description="Workspace-relative or authorized absolute UTF-8 file path."
    )

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        return _read_path(value)


class ViewImageInput(StrictToolModel):
    path: StrictStr = Field(
        min_length=1,
        max_length=4_096,
        description="Path to an image in the workspace or an active Skill root.",
    )

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        parts = value.split("/")
        if value.startswith("/"):
            parts = parts[1:]
        if (
            not value
            or "\x00" in value
            or "\\" in value
            or value.endswith("/")
            or any(part in {"", ".", ".."} for part in parts)
        ):
            raise ValueError("invalid_path")
        return value


class ReadFileRangeInput(ReadFileInput):
    startLine: StrictInt = Field(ge=1, description="First line to read, one-based.")
    endLine: StrictInt = Field(ge=1, description="Last line to read, inclusive.")

    @model_validator(mode="after")
    def validate_range(self):
        if self.startLine > self.endLine or self.endLine - self.startLine >= 2_000:
            raise ValueError("invalid_line_range")
        return self


class SearchTextInput(StrictToolModel):
    query: StrictStr = Field(
        min_length=1,
        max_length=512,
        description="Single-line text to find; set regex=true to interpret it as a regular expression.",
    )
    path: StrictStr = Field(
        default=".",
        description="Workspace-relative or authorized absolute search scope; defaults to '.'.",
    )
    regex: bool = Field(
        default=False,
        description="Treat query as a regular expression instead of a literal.",
    )
    includeGlobs: tuple[StrictStr, ...] = Field(
        default=(),
        max_length=SEARCH_TEXT_MAX_INCLUDE_GLOBS,
        description="Optional workspace-relative file globs to include.",
    )
    maxResults: StrictInt = Field(
        default=SEARCH_TEXT_MAX_RESULTS,
        ge=1,
        le=SEARCH_TEXT_MAX_RESULTS,
        description="Maximum matching lines to return.",
    )
    yieldTimeMs: Annotated[StrictInt, BeforeValidator(_cap_initial_wait)] = Field(
        default=10_000,
        ge=250,
        le=30_000,
        description="How long to wait for this search before returning a sessionId. Values above 30000 are capped; the search continues.",
    )

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        return _read_path(value, allow_dot=True)

    @field_validator("query")
    @classmethod
    def validate_query(cls, value: str) -> str:
        if "\n" in value or "\r" in value:
            raise ValueError("query_must_be_single_line")
        return _utf8_limit(value, 512, "query_too_large")

    @field_validator("includeGlobs")
    @classmethod
    def validate_include_globs(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        for value in values:
            if (
                not value
                or "\x00" in value
                or "\n" in value
                or "\r" in value
                or "\\" in value
                or value.startswith("/")
                or any(part in {"", ".", ".."} for part in value.split("/"))
            ):
                raise ValueError("invalid_include_glob")
            _utf8_limit(value, 512, "include_glob_too_large")
        return values


class SearchTextWaitInput(StrictToolModel):
    sessionId: StrictStr = Field(
        min_length=1,
        max_length=128,
        description="Running search session returned by search_text.",
    )
    yieldTimeMs: Annotated[StrictInt, BeforeValidator(_cap_followup_wait)] = Field(
        default=30_000,
        ge=250,
        le=60_000,
        description="How long to wait for additional search results. Values above 60000 are capped; the search continues.",
    )


class ApplyPatchInput(StrictToolModel):
    patch: StrictStr = Field(
        min_length=1,
        description=(
            "Complete Codex Patch text from *** Begin Patch to *** End Patch. "
            "Use actual newlines and do not include Markdown fences."
        ),
    )

    @field_validator("patch")
    @classmethod
    def validate_patch_bytes(cls, value: str) -> str:
        return _utf8_limit(value, MAX_PATCH_BYTES, "patch_too_large")


class NetworkAccess(StrEnum):
    DEFAULT = "default"
    REQUEST = "request"


class GitWriteAccess(StrEnum):
    DEFAULT = "default"
    REQUEST = "request"


SHELL_DISPLAY_INTENT_FIELD = "display_intent"
MAX_SHELL_DISPLAY_INTENT_LENGTH = 120
# Longer text is shortened after redaction; cutting first could split a
# credential so that the remaining part is no longer recognized.
MAX_SHELL_DISPLAY_INTENT_INPUT_LENGTH = 2_000


_PERMISSION_GROUP_FIELDS = frozenset((
    "networkAccess", "gitWriteAccess", "sandboxPermissions", "additionalPermissions", "justification",
))
# Model-level permission errors, phrased so the model can fix the request.
_PERMISSION_GROUP_HINTS = {
    "sandbox_override_justification_required": "sandboxPermissions other than use_default needs justification",
    "network_access_justification_required": 'networkAccess="request" needs justification',
    "git_write_access_justification_required": 'gitWriteAccess="request" needs justification',
    "permission_intent_justification_required": 'networkAccess or gitWriteAccess "request" needs justification',
    "additional_permissions_required": 'sandboxPermissions="with_additional_permissions" needs additionalPermissions',
    "additional_permissions do not match sandbox mode": (
        'additionalPermissions needs sandboxPermissions="with_additional_permissions"'
    ),
    "network_access_conflict": (
        'networkAccess="request" cannot be combined with sandboxPermissions or additionalPermissions'
    ),
    "permission_intent_conflict": (
        'networkAccess or gitWriteAccess "request" cannot be combined with sandboxPermissions or additionalPermissions'
    ),
}


class RunShellInput(StrictToolModel):
    # Keep the advertised contract closed while tolerating unused model arguments.
    model_config = ConfigDict(
        extra="ignore", json_schema_extra={"additionalProperties": False}
    )

    command: StrictStr = Field(
        min_length=1,
        max_length=16 * 1024,
        validation_alias=AliasChoices("command", "cmd"),
        description=(
            "Command to execute in the user's default shell after Runtime sets cwd. "
            "Relative paths use cwd."
        ),
    )
    cwd: StrictStr = Field(
        default=".",
        validation_alias=AliasChoices("cwd", "workdir"),
        description=(
            "Starting directory. Defaults to the current Run's workspace when omitted or set to '.'. "
            "Relative paths start at that workspace root; canonical absolute paths follow the current Run permissions."
        ),
    )
    tty: StrictBool = Field(
        default=False,
        description="Allocate a controlling terminal for an interactive command. Defaults to false (PIPE).",
    )
    columns: StrictInt = Field(default=100, ge=2, le=500, description="Initial terminal width; used only with tty=true.")
    rows: StrictInt = Field(default=30, ge=2, le=500, description="Initial terminal height; used only with tty=true.")
    yieldTimeMs: Annotated[
        StrictInt, BeforeValidator(_cap_shell_foreground_wait), BeforeValidator(_floor_shell_wait)
    ] = Field(
        default=SHELL_FOREGROUND_WAIT_MS,
        validation_alias=AliasChoices("yieldTimeMs", "yield_time_ms"),
        ge=250,
        le=MAX_SHELL_FOREGROUND_WAIT_MS,
        description=(
            "How long to wait for the command before returning. Defaults to 120000 ms "
            "(10000 ms with tty=true); effective range is 250-300000 ms. A PIPE command still running "
            "then continues in the background and its result is delivered when it exits. A running session "
            "returns sessionId; use write_stdin only to send it input."
        ),
    )
    runInBackground: StrictBool = Field(
        default=False,
        validation_alias=AliasChoices("runInBackground", "run_in_background"),
        exclude_if=lambda value: value is False,
        description=(
            "Return right away instead of waiting; Runtime delivers the result when the command exits. "
            "Use it only for long work you do not need for your next step, or to start several long "
            "commands together. Otherwise omit it: a command still running after the wait moves to the "
            "background on its own. Do not use it for servers or watchers that never exit; start those "
            "with & or stop them before you finish."
        ),
    )
    dependencyBindingId: StrictStr | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        min_length=1,
        max_length=256,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$",
        description=(
            "Verified runtime environment binding; normally selected automatically."
        ),
    )
    networkAccess: NetworkAccess = Field(
        default=NetworkAccess.DEFAULT,
        description='Set to "request" only when the current Run lacks network access. In full_access use "default".',
    )
    gitWriteAccess: GitWriteAccess = Field(
        default=GitWriteAccess.DEFAULT,
        description=(
            'Set to "request" for Git metadata write permission in the repository containing cwd. '
            'Set cwd to the target repository or its subdirectory and include justification. '
            'In full_access use "default".'
        ),
    )
    sandboxPermissions: SandboxPermissions = SandboxPermissions.USE_DEFAULT
    additionalPermissions: AdditionalPermissionProfile | None = None
    justification: StrictStr | None = Field(
        default=None,
        max_length=2_000,
        description="Short user-facing reason for the requested permission.",
    )

    @classmethod
    def _unknown_argument_names(cls, arguments: dict[str, object]) -> tuple[str, ...]:
        accepted = set(cls.model_fields)
        for field in cls.model_fields.values():
            if isinstance(field.validation_alias, AliasChoices):
                accepted.update(
                    name for name in field.validation_alias.choices
                    if isinstance(name, str)
                )
        return tuple(sorted(name for name in arguments if name not in accepted))

    @classmethod
    def filter_arguments_json(cls, value: str) -> tuple[RunShellInput, tuple[str, ...]]:
        parsed, ignored, _issue = cls._filter_arguments_json(value)
        return parsed, ignored

    @classmethod
    def _filter_arguments_json(
        cls, value: str,
    ) -> tuple[RunShellInput, tuple[str, ...], str | None]:
        arguments = json.loads(value)
        if not isinstance(arguments, dict):
            return cls.model_validate_json(value), (), None
        ignored = set(cls._unknown_argument_names(arguments))
        arguments = {name: value for name, value in arguments.items() if name not in ignored}
        required = {name for name, field in cls.model_fields.items() if field.is_required()}
        permission_issue: str | None = None
        while True:
            try:
                parsed = cls.model_validate_json(json.dumps(arguments, ensure_ascii=False))
                return parsed, tuple(sorted(ignored)), permission_issue
            except ValidationError as error:
                issues = error.errors(include_url=False, include_input=False)
                invalid = {issue["loc"][0] for issue in issues if issue["loc"]}
                if invalid & required:
                    raise
                if any(not issue["loc"] for issue in issues):
                    # Permission fields form one request; discard an invalid combination together.
                    invalid.update(_PERMISSION_GROUP_FIELDS)
                    permission_issue = permission_issue or next((
                        hint for issue in issues if not issue["loc"]
                        for code, hint in _PERMISSION_GROUP_HINTS.items()
                        if code in str(issue.get("msg", ""))
                    ), None)
                discarded = invalid.intersection(arguments)
                if not discarded:
                    raise
                ignored.update(discarded)
                arguments = {
                    name: value for name, value in arguments.items() if name not in discarded
                }

    @classmethod
    def ignored_argument_names(cls, arguments: dict[str, object]) -> tuple[str, ...]:
        try:
            return cls.filter_arguments_json(json.dumps(arguments, ensure_ascii=False))[1]
        except ValidationError:
            return cls._unknown_argument_names(arguments)

    @classmethod
    def discarded_permission_reason(cls, arguments: dict[str, object]) -> str | None:
        """Explain why a well-typed permission group was dropped, without values."""
        try:
            return cls._filter_arguments_json(json.dumps(arguments, ensure_ascii=False))[2]
        except ValidationError:
            return None

    @field_validator("command")
    @classmethod
    def validate_command(cls, value: str) -> str:
        return _utf8_limit(value, 16 * 1024, "command_too_large")

    @field_validator("cwd")
    @classmethod
    def validate_cwd(cls, value: str) -> str:
        return _read_path(value, allow_dot=True)

    @model_validator(mode="after")
    def validate_permissions(self):
        high_level_request = (
            self.networkAccess is NetworkAccess.REQUEST
            or self.gitWriteAccess is GitWriteAccess.REQUEST
        )
        if high_level_request:
            if (
                self.sandboxPermissions is not SandboxPermissions.USE_DEFAULT
                or (
                    self.additionalPermissions is not None
                    and not self.additionalPermissions.is_empty
                )
            ):
                raise ValueError(
                    "network_access_conflict"
                    if self.networkAccess is NetworkAccess.REQUEST
                    and self.gitWriteAccess is GitWriteAccess.DEFAULT
                    else "permission_intent_conflict"
                )
            if not self.justification:
                raise ValueError(
                    "network_access_justification_required"
                    if self.networkAccess is NetworkAccess.REQUEST
                    and self.gitWriteAccess is GitWriteAccess.DEFAULT
                    else "git_write_access_justification_required"
                    if self.gitWriteAccess is GitWriteAccess.REQUEST
                    and self.networkAccess is NetworkAccess.DEFAULT
                    else "permission_intent_justification_required"
                )
            return self
        if self.additionalPermissions is None:
            if (
                self.sandboxPermissions
                is SandboxPermissions.WITH_ADDITIONAL_PERMISSIONS
            ):
                raise ValueError("additional_permissions_required")
        else:
            self.additionalPermissions.validate_for(self.sandboxPermissions)
        if (
            self.sandboxPermissions is not SandboxPermissions.USE_DEFAULT
            and not self.justification
        ):
            raise ValueError("sandbox_override_justification_required")
        return self

    @property
    def effective_sandbox_permissions(self) -> SandboxPermissions:
        if (
            self.networkAccess is NetworkAccess.REQUEST
            or self.gitWriteAccess is GitWriteAccess.REQUEST
        ):
            return SandboxPermissions.WITH_ADDITIONAL_PERMISSIONS
        return self.sandboxPermissions

    @property
    def effective_additional_permissions(self) -> AdditionalPermissionProfile | None:
        if self.networkAccess is NetworkAccess.REQUEST:
            return AdditionalPermissionProfile(
                network=NetworkPermissions(enabled=True)
            )
        return self.additionalPermissions


class WriteStdinInput(StrictToolModel):
    sessionId: StrictStr = Field(
        min_length=1,
        max_length=256,
        validation_alias=AliasChoices("sessionId", "session_id"),
        description="Running shell session identifier returned by run_shell.",
    )
    chars: StrictStr = Field(
        default="",
        max_length=16 * 1024,
        description=("Input to write. Empty input polls. For PTY sessions, send terminal bytes "
                     "such as \\r (Enter) or \\u0003 (Ctrl-C); a handled Ctrl-C may leave the process running. "
                     "Use control_shell to stop it explicitly. PIPE Ctrl-C keeps the existing stop behavior."),
    )
    yieldTimeMs: Annotated[
        StrictInt, BeforeValidator(_cap_followup_wait), BeforeValidator(_floor_shell_wait)
    ] = Field(
        default=30_000,
        validation_alias=AliasChoices("yieldTimeMs", "yield_time_ms"),
        ge=250,
        le=60_000,
        description=(
            "Wait before returning output. Defaults to 250 ms for non-empty input, otherwise 30000 ms; "
            "effective range is 250-60000 ms. The process continues after this window."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def default_input_wait(cls, value: object) -> object:
        if (
            isinstance(value, dict)
            and isinstance(value.get("chars"), str)
            and value["chars"]
            and "yieldTimeMs" not in value
            and "yield_time_ms" not in value
        ):
            return {**value, "yieldTimeMs": 250}
        return value

    @field_validator("chars")
    @classmethod
    def validate_chars(cls, value: str) -> str:
        return _utf8_limit(value, 16 * 1024, "stdin_input_too_large")


class ControlShellInput(StrictToolModel):
    sessionId: StrictStr = Field(
        min_length=1, max_length=256,
        validation_alias=AliasChoices("sessionId", "session_id"),
        description="Shell session returned by run_shell in this Run.",
    )
    action: Literal["resize", "terminate", "close_stdin", "background"] = Field(
        description=(
            "resize a PTY, terminate the command, close PIPE stdin, or background: move a running "
            "session to the background so its result is delivered when it exits."
        ),
    )
    columns: StrictInt | None = Field(default=None, ge=2, le=500)
    rows: StrictInt | None = Field(default=None, ge=2, le=500)
    yieldTimeMs: Annotated[
        StrictInt, BeforeValidator(_cap_followup_wait), BeforeValidator(_floor_shell_wait)
    ] = Field(default=250, validation_alias=AliasChoices("yieldTimeMs", "yield_time_ms"), ge=250, le=60_000)

    @model_validator(mode="after")
    def validate_operation(self) -> ControlShellInput:
        if self.action == "resize":
            if self.columns is None or self.rows is None:
                raise ValueError("resize_requires_columns_and_rows")
        elif self.columns is not None or self.rows is not None:
            raise ValueError("terminal_size_requires_resize")
        return self


SKILL_READ_PAGE_BYTES = 24_000
SKILL_RESOURCE_METADATA_BYTES = 4 * 1024
SKILL_RESOURCE_MAX_ENTRIES = 40
_SKILL_PATH_SEGMENT = r"(?:[^./\\\x00][^/\\\x00]*|\.[^./\\\x00][^/\\\x00]*|\.\.[^/\\\x00]+)"
SKILL_RESOURCE_PATH_PATTERN = rf"^(?:\.|{_SKILL_PATH_SEGMENT}(?:/{_SKILL_PATH_SEGMENT})*)$"


class SkillReadInput(StrictToolModel):
    qualifiedId: StrictStr = Field(
        min_length=1,
        max_length=129,
        pattern=r"^[a-z][a-z0-9_-]{0,63}:[a-z][a-z0-9-]{0,63}$",
        description="name of an <available_skills> entry, e.g. user:pdf",
    )
    offset: int = Field(default=0, ge=0, le=MAX_SKILL_FILE_BYTES, description="UTF-8 byte offset; use nextOffset from the previous page.")
    maxBytes: int = Field(default=SKILL_READ_PAGE_BYTES, ge=4, le=SKILL_READ_PAGE_BYTES, description="Maximum content bytes per page.")

    @field_validator("qualifiedId", mode="before")
    @classmethod
    def validate_qualified_id(cls, value: object) -> object:
        if isinstance(value, str) and 1 <= len(value) <= 129 and not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}:[a-z][a-z0-9-]{0,63}", value):
            raise ValueError("invalid_qualified_skill_id")
        return value


class SkillReadResourceInput(SkillReadInput):
    resourcePath: StrictStr = Field(
        min_length=1,
        max_length=512,
        pattern=SKILL_RESOURCE_PATH_PATTERN,
        description="Relative to the Skill root, e.g. references/api.md. No leading '/' or '..'. Use '.' to list the root.",
    )

    @field_validator("resourcePath")
    @classmethod
    def validate_resource_path(cls, value: str) -> str:
        return _relative_path(value, allow_dot=True)


class SkillFileInput(StrictToolModel):
    path: StrictStr = Field(min_length=1, max_length=512)
    content: StrictStr = Field(max_length=MAX_SKILL_FILE_BYTES)

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        path = _relative_path(value)
        if path == "SKILL.md":
            raise ValueError("reserved_skill_path")
        return path

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("invalid_skill_content")
        return _utf8_limit(value, MAX_SKILL_FILE_BYTES, "skill_content_too_large")


class SkillCreateInput(StrictToolModel):
    name: StrictStr = Field(min_length=1, max_length=64)
    description: StrictStr = Field(min_length=1, max_length=1024)
    instructions: StrictStr = Field(min_length=1, max_length=MAX_SKILL_FILE_BYTES)
    files: tuple[SkillFileInput, ...] = Field(
        default=(), max_length=MAX_SKILL_CREATE_FILES - 1
    )

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", value):
            raise ValueError("invalid_skill_name")
        return value

    @field_validator("description")
    @classmethod
    def validate_description(cls, value: str) -> str:
        if (
            value.strip() != value
            or len(value.splitlines()) != 1
            or "\x00" in value
            or value[0] in "\"'"
            or value[-1] in "\"'"
        ):
            raise ValueError("invalid_skill_description")
        return _utf8_limit(value, 1024, "skill_description_too_large")

    @field_validator("instructions")
    @classmethod
    def validate_instructions(cls, value: str) -> str:
        if not value.strip() or "\x00" in value:
            raise ValueError("invalid_skill_instructions")
        return _utf8_limit(
            value.strip() + "\n", MAX_SKILL_FILE_BYTES, "skill_instructions_too_large"
        )

    @model_validator(mode="after")
    def validate_files(self):
        paths = [value.path for value in self.files]
        if len(paths) != len(set(paths)):
            raise ValueError("duplicate_skill_path")
        if any(
            parent == other
            for path in paths
            for parent in PurePosixPath(path).parents
            for other in paths
            if parent != PurePosixPath(".")
        ):
            raise ValueError("conflicting_skill_path")
        document_bytes = len(skill_document(self.name, self.description, self.instructions))
        if document_bytes > MAX_SKILL_FILE_BYTES:
            raise ValueError("skill_instructions_too_large")
        total = document_bytes + sum(
            len(value.content.encode("utf-8")) for value in self.files
        )
        if total > MAX_SKILL_CREATE_TOTAL_BYTES:
            raise ValueError("skill_too_large")
        return self


class SkillInstallInput(StrictToolModel):
    # Omitted sources stay omitted so calls saved before `path` existed
    # normalize to the same arguments when a pending approval resumes.
    url: StrictStr | None = Field(
        default=None, min_length=1, max_length=2048, exclude_if=lambda value: value is None,
        description="Exact public GitHub tree URL: https://github.com/<owner>/<repo>/tree/<ref>/<path>.",
    )
    path: StrictStr | None = Field(
        default=None, min_length=1, max_length=4096, exclude_if=lambda value: value is None,
        description=(
            "Absolute path of a local skill directory that contains SKILL.md, such as one another "
            "tool installed under ~/.agents/skills. The complete tree is copied into Eidos."
        ),
    )

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        parsed = urllib.parse.urlparse(value)
        parts = [part for part in parsed.path.split("/") if part]
        component = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")
        if (
            parsed.scheme != "https"
            or parsed.hostname != "github.com"
            or parsed.port is not None
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
            or len(parts) < 5
            or parts[2] != "tree"
            or not component.fullmatch(parts[0])
            or not component.fullmatch(parts[1].removesuffix(".git"))
            or any(part in {"", ".", ".."} for part in parts[3:])
        ):
            raise ValueError("invalid_skill_url")
        owner, repo, ref = parts[0], parts[1].removesuffix(".git"), parts[3]
        return f"https://github.com/{owner}/{repo}/tree/{ref}/{'/'.join(parts[4:])}"

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if "\x00" in value or not (PureWindowsPath(value) if local_files.WINDOWS else PurePosixPath(value)).is_absolute():
            raise ValueError("invalid_skill_path")
        return value

    @model_validator(mode="after")
    def one_source(self):
        if (self.url is None) == (self.path is None):
            raise ValueError("skill_source_required")
        return self


class ToolSearchInput(StrictToolModel):
    query: StrictStr = Field(
        min_length=1,
        max_length=256,
        description="Tool name, capability keywords, description text, or source metadata to search for.",
    )
    limit: StrictInt = Field(
        default=10,
        ge=1,
        le=16,
        description="Maximum number of matching tools to return. Defaults to 10.",
    )

    @field_validator("query")
    @classmethod
    def validate_query(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("empty_tool_search_query")
        return _utf8_limit(normalized, 256, "tool_search_query_too_large")


class SearchMatch(StrictToolModel):
    path: StrictStr
    line: StrictInt = Field(ge=1)
    column: StrictInt = Field(ge=1)
    preview: StrictStr


class ToolSearchHit(StrictToolModel):
    name: StrictStr
    description: StrictStr
    provenance: dict[str, object]
    score: StrictInt = Field(ge=0)


class ListFilesResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("paths", "truncated")
    paths: tuple[StrictStr, ...] | None = None
    truncated: bool | None = None
    truncationReason: StrictStr | None = None


class ReadFileResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "path", "content", "sizeBytes", "sha256", "truncated",
    )
    path: StrictStr | None = None
    content: StrictStr | None = None
    sizeBytes: StrictInt | None = Field(default=None, ge=0)
    sha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    truncated: bool | None = None
    truncationReason: StrictStr | None = None


class ViewImageResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "path", "mime", "size", "sha256",
    )
    path: StrictStr | None = None
    mime: Literal["image/png", "image/jpeg"] | None = None
    size: StrictInt | None = Field(default=None, ge=1)
    sha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class ReadFileRangeResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "path", "content", "sizeBytes", "sha256", "startLine", "endLine",
    )
    path: StrictStr | None = None
    content: StrictStr | None = None
    sizeBytes: StrictInt | None = Field(default=None, ge=0)
    sha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    startLine: StrictInt | None = Field(default=None, ge=1)
    endLine: StrictInt | None = Field(default=None, ge=1)
    nextLine: StrictInt | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def validate_range(self):
        if (
            self.startLine is not None
            and self.endLine is not None
            and self.startLine > self.endLine
        ):
            raise ValueError("invalid_returned_range")
        if (
            self.nextLine is not None
            and self.endLine is not None
            and self.nextLine <= self.endLine
        ):
            raise ValueError("invalid_next_line")
        return self


class SearchTextResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "matches", "scannedBytes", "truncated",
    )
    matches: tuple[SearchMatch, ...] | None = None
    scannedBytes: StrictInt | None = Field(default=None, ge=0)
    truncated: bool | None = None
    truncationReason: StrictStr | None = None
    sessionId: StrictStr | None = None
    continuation: StrictStr | None = None


class WorkspaceResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("path",)
    path: StrictStr | None = None
    sha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    baseSha256: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    sizeBytes: StrictInt | None = Field(default=None, ge=0)
    commandOutcome: StrictStr | None = None
    workspaceChanged: bool | None = None
    workspaceDiffHash: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    workspaceManifestComplete: bool | None = None
    workspaceManifestTruncated: bool | None = None
    workspaceDiffIncomplete: bool | None = None
    workspaceChangeState: Literal["unchanged", "changed", "unknown"] | None = None
    created: tuple[StrictStr, ...] | None = None
    modified: tuple[StrictStr, ...] | None = None
    deleted: tuple[StrictStr, ...] | None = None


class AppliedPatchChangeData(StrictToolModel):
    path: StrictStr
    kind: Literal["add", "update", "delete", "move"]
    oldPath: StrictStr | None = None
    newPath: StrictStr | None = None


class PossibleSyntaxError(StrictToolModel):
    path: StrictStr
    line: StrictInt = Field(ge=1)
    column: StrictInt = Field(ge=1)
    message: StrictStr


class ApplyPatchResultData(WorkspaceResultData):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("changes",)
    changes: tuple[AppliedPatchChangeData, ...] | None = None
    # Advisory parse errors this patch introduced; the patch is already applied.
    possibleSyntaxErrors: tuple[PossibleSyntaxError, ...] | None = None


class SkillInvocationMetadata(StrictToolModel):
    skillQualifiedId: StrictStr
    invocationType: Literal["implicit", "explicit", "model_read"]
    source: StrictStr
    provenance: dict[str, StrictStr]


class RuntimeDependencyBindingProvenance(StrictToolModel):
    bindingId: StrictStr = Field(
        min_length=1,
        max_length=256,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$",
    )
    manifestSha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    requirementsSha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    snapshotSha256: StrictStr | None = Field(
        default=None,
        pattern=r"^[0-9a-f]{64}$",
    )
    source: StrictStr = Field(min_length=1, max_length=128)
    skillQualifiedId: StrictStr | None = Field(
        default=None,
        min_length=1,
        max_length=256,
    )


class RunShellResultData(WorkspaceResultData):
    ALLOW_SUCCESS_RECONCILIATION: ClassVar[bool] = True
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "stdout", "stderr", "truncated", "termination",
        "workspaceChanged",
    )
    sessionId: StrictStr | None = None
    executionStatus: Literal["running", "exited"] | None = None
    transport: Literal["pipe", "pty"] | None = None
    outputMerged: bool | None = None
    columns: StrictInt | None = Field(default=None, ge=2, le=500)
    rows: StrictInt | None = Field(default=None, ge=2, le=500)
    outputRevision: StrictInt | None = Field(default=None, ge=0, le=9_007_199_254_740_991)
    controlAction: Literal["resize", "terminate", "close_stdin", "background"] | None = None
    # How a running command became a background command whose result Runtime delivers.
    background: Literal["auto", "explicit", "promoted"] | None = None
    outputCallId: StrictStr | None = Field(default=None, max_length=256)
    outputComplete: bool | None = None
    outputCaptureError: Literal[
        "output_read_failed", "process_drain_failed", "process_termination_failed",
        "sensitive_content_rejected", "output_persistence_failed",
        "output_projection_failed",
    ] | None = None
    exitCode: StrictInt | None = None
    # A running session whose command exited while its background processes
    # continue. The final exitCode arrives when the session ends.
    backgroundProcesses: bool | None = None
    leaderExitCode: StrictInt | None = None
    stdout: StrictStr | None = None
    stderr: StrictStr | None = None
    truncated: bool | None = None
    truncationReason: StrictStr | None = None
    originalBytes: StrictInt | None = Field(
        default=None, ge=0, le=9_007_199_254_740_991
    )
    omittedBytes: StrictInt | None = Field(
        default=None, ge=0, le=9_007_199_254_740_991
    )
    termination: StrictStr | None = None
    durationMs: StrictInt | None = Field(default=None, ge=0)
    attemptCount: StrictInt | None = Field(default=None, ge=0, le=2)
    shellKind: Literal["zsh", "bash", "sh", "powershell"] | None = None
    environmentSource: Literal["captured", "fallback"] | None = None
    sandboxed: bool | None = None
    sandboxPermissions: SandboxPermissions | None = None
    escalated: bool | None = None
    profileHash: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    sandboxDenialCategory: Literal[
        "filesystem_read",
        "filesystem_write",
        "network",
        "execution",
        "process",
        "unknown",
    ] | None = None
    effectivePermissionsSummary: dict[str, object] | None = None
    skillInvocation: SkillInvocationMetadata | None = None
    dependencyBinding: RuntimeDependencyBindingProvenance | None = Field(
        default=None
    )
    # These optional fields keep the pre-integration flat result shape
    # readable for older consumers while the nested object is canonical.
    qualifiedId: StrictStr | None = None
    skillQualifiedId: StrictStr | None = None
    invocationType: Literal["implicit", "explicit", "model_read"] | None = None
    source: StrictStr | None = None
    provenance: dict[str, StrictStr] | None = None


class WriteStdinResultData(RunShellResultData):
    pass


class ControlShellResultData(RunShellResultData):
    pass


class SkillResourceEntry(StrictToolModel):
    resourcePath: StrictStr = Field(min_length=1, max_length=512, pattern=SKILL_RESOURCE_PATH_PATTERN)
    sizeBytes: StrictInt = Field(ge=0)
    type: Literal["text", "binary", "script", "directory"]


class SkillResourceListingData(StrictToolModel):
    qualifiedId: StrictStr
    resourcePath: StrictStr
    resourceType: Literal["directory"]
    pluginId: StrictStr
    skillRoot: StrictStr
    resources: list[SkillResourceEntry] = Field(max_length=SKILL_RESOURCE_MAX_ENTRIES)
    resourcesTruncated: StrictBool


class SkillReadResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "qualifiedId", "content", "contentHash", "pluginId",
        "pluginVersion", "pluginHash",
    )
    qualifiedId: StrictStr | None = None
    content: StrictStr | None = None
    startByte: int | None = Field(default=None, ge=0)
    endByte: int | None = Field(default=None, ge=0)
    totalBytes: int | None = Field(default=None, ge=0)
    nextOffset: int | None = Field(default=None, ge=0)
    contentHash: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    pluginId: StrictStr | None = None
    pluginVersion: StrictStr | None = None
    pluginHash: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    skillRoot: StrictStr | None = None
    resources: list[SkillResourceEntry] | None = Field(default=None, max_length=SKILL_RESOURCE_MAX_ENTRIES)
    resourcesTruncated: StrictBool | None = None


class SkillResourceResultData(SkillReadResultData):
    SUCCESS_ALTERNATIVES: ClassVar[tuple[type[BaseModel], ...]] = (SkillResourceListingData,)
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "qualifiedId", "resourcePath", "content", "contentHash", "pluginId",
    )
    resourcePath: StrictStr | None = None
    resourceType: Literal["text", "binary", "script", "directory"] | None = None
    absolutePath: StrictStr | None = None
    sizeBytes: StrictInt | None = Field(default=None, ge=0)
    maxBytes: StrictInt | None = Field(default=None, ge=0)
    candidates: list[StrictStr] | None = Field(default=None, max_length=5)


class SkillChangeResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "path", "qualifiedId", "contentHash",
    )
    path: StrictStr | None = None
    qualifiedId: StrictStr | None = None
    contentHash: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )


class ToolSearchResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = (
        "hits", "totalMatches", "truncated",
    )
    query: StrictStr | None = None
    hits: tuple[ToolSearchHit, ...] | None = None
    totalMatches: StrictInt | None = Field(default=None, ge=0)
    truncated: bool | None = None
    truncationReason: StrictStr | None = None


class McpResultData(StrictToolModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("isError",)
    text: StrictStr | None = None
    structuredContent: dict[str, object] | None = None
    isError: bool | None = None


class CanonicalToolResultBase(StrictToolModel):
    schemaVersion: Literal[1] = 1
    toolContractVersion: Literal[1] = 1
    toolName: StrictStr
    outcome: Literal[
        "success", "error", "skipped", "rejected", "interrupted",
        "unavailable", "declined",
    ]
    code: StrictStr
    summary: StrictStr
    sideEffectsMayExist: bool = False
    reconciliationRequired: bool = False

    @model_validator(mode="after")
    def validate_json_numbers(self):
        _validate_json_numbers(self.model_dump(mode="python"))
        if self.reconciliationRequired and not self.sideEffectsMayExist:
            raise ValueError("reconciliation_requires_side_effects")
        return self


_RESULT_MODELS: dict[type[BaseModel], type[BaseModel]] = {}


def result_model(data_model: type[BaseModel]) -> type[BaseModel]:
    model = _RESULT_MODELS.get(data_model)
    if model is None:
        required_fields: dict[str, tuple[object, object]] = {}
        for name in data_model.SUCCESS_REQUIRED:
            field = data_model.model_fields[name]
            required_field = copy(field)
            required_field.default = PydanticUndefined
            required_field.default_factory = None
            required_fields[name] = (_without_none(field.annotation), required_field)
        success_data_model = create_model(
            f"{data_model.__name__.removesuffix('Data')}SuccessData",
            __base__=data_model,
            **required_fields,
        )
        success_types = (success_data_model, *getattr(data_model, "SUCCESS_ALTERNATIVES", ()))
        success_data_type = Union[success_types] if len(success_types) > 1 else success_data_model
        success_envelope = create_model(
            f"{data_model.__name__.removesuffix('Data')}SuccessResult",
            __base__=CanonicalToolResultBase,
            outcome=(Literal["success"], "success"),
            data=(success_data_type, ...),
            sideEffectsMayExist=(bool, False),
            reconciliationRequired=(
                bool if getattr(data_model, "ALLOW_SUCCESS_RECONCILIATION", False)
                else Literal[False],
                False,
            ),
        )
        failure_envelope = create_model(
            f"{data_model.__name__.removesuffix('Data')}FailureResult",
            __base__=CanonicalToolResultBase,
            outcome=(
                Literal[
                    "error", "skipped", "rejected", "interrupted",
                    "unavailable", "declined",
                ],
                ...,
            ),
            data=(data_model, ...),
        )
        result_union = Annotated[
            Union[success_envelope, failure_envelope],
            Field(discriminator="outcome"),
        ]
        model = type(
            f"{data_model.__name__.removesuffix('Data')}Result",
            (RootModel[result_union],),
            {"__module__": __name__},
        )
        _RESULT_MODELS[data_model] = model
    return model


def _without_none(annotation: object) -> object:
    origin = get_origin(annotation)
    if origin in {Union, UnionType}:
        members = tuple(member for member in get_args(annotation) if member is not type(None))
        if len(members) == 1:
            return members[0]
        return Union[members]  # type: ignore[index]
    return annotation


class ToolUiResult(StrictToolModel):
    schemaVersion: Literal[1] = 1
    toolName: StrictStr
    outcome: StrictStr
    code: StrictStr
    summary: StrictStr
    data: dict[str, object]
    sideEffectsMayExist: bool
    reconciliationRequired: bool


class ToolResultProjection(StrictToolModel):
    canonical_result: dict[str, object]
    model_result: dict[str, object]
    ui_result: dict[str, object]
    log_preview: StrictStr
    progress_fingerprint: StrictStr


class ToolResultProjector(Protocol):
    policy_id: str
    policy_version: int

    def project(
        self,
        descriptor: object,
        canonical_result: dict[str, object],
    ) -> ToolResultProjection: ...


class VersionedToolResultProjector:
    def __init__(
        self,
        policy_id: str,
        *,
        set_fields: frozenset[str] = frozenset(),
    ) -> None:
        self.policy_id = policy_id
        self.policy_version = 1
        self.set_fields = set_fields

    def project(
        self,
        descriptor: object,
        canonical_result: dict[str, object],
    ) -> ToolResultProjection:
        spec = getattr(descriptor, "spec", None)
        tool_name = getattr(spec, "name", None) or canonical_result.get("toolName")
        return _project_tool_result(
            str(tool_name), canonical_result, set_fields=set(self.set_fields)
        )


LIST_FILES_PROJECTOR = VersionedToolResultProjector(
    "list_files", set_fields=frozenset({"paths"})
)
READ_FILE_PROJECTOR = VersionedToolResultProjector("read_file")
READ_FILE_RANGE_PROJECTOR = VersionedToolResultProjector("read_file_range")
SEARCH_TEXT_PROJECTOR = VersionedToolResultProjector("search_text")
FILE_CHANGE_PROJECTOR = VersionedToolResultProjector(
    "file_change", set_fields=frozenset({"created", "modified", "deleted"})
)
SHELL_PROJECTOR = VersionedToolResultProjector(
    "run_shell", set_fields=frozenset({"created", "modified", "deleted"})
)
SKILL_READ_PROJECTOR = VersionedToolResultProjector("skill_read")
SKILL_RESOURCE_PROJECTOR = VersionedToolResultProjector("skill_resource")
SKILL_CHANGE_PROJECTOR = VersionedToolResultProjector("skill_change")
TOOL_SEARCH_PROJECTOR = VersionedToolResultProjector("tool_search")
VIEW_IMAGE_PROJECTOR = VersionedToolResultProjector("view_image")
MCP_PROJECTOR = VersionedToolResultProjector("mcp")
MEMORY_PROJECTOR = VersionedToolResultProjector("memory")
GENERIC_PROJECTOR = VersionedToolResultProjector("generic")

PROJECTORS: dict[str, VersionedToolResultProjector] = {
    projector.policy_id: projector
    for projector in (
        LIST_FILES_PROJECTOR,
        READ_FILE_PROJECTOR,
        READ_FILE_RANGE_PROJECTOR,
        SEARCH_TEXT_PROJECTOR,
        FILE_CHANGE_PROJECTOR,
        SHELL_PROJECTOR,
        SKILL_READ_PROJECTOR,
        SKILL_RESOURCE_PROJECTOR,
        SKILL_CHANGE_PROJECTOR,
        TOOL_SEARCH_PROJECTOR,
        VIEW_IMAGE_PROJECTOR,
        MCP_PROJECTOR,
        MEMORY_PROJECTOR,
        GENERIC_PROJECTOR,
    )
}


_MODEL_TOTAL_BYTES = 48 * 1024
_MODEL_STRING_BYTES = 16 * 1024
# Shell output gets its own budget: a single stream may use most of it, and
# the serialized fit shrinks both streams when stdout and stderr are large.
_MODEL_SHELL_TOTAL_BYTES = 64 * 1024
_MODEL_SHELL_STREAM_BYTES = 32 * 1024
_MODEL_OUTPUT_MARKER = "\n[... model output omitted ...]\n"
_MODEL_MAX_DEPTH = 8
_MODEL_MAX_NODES = 1_000
_MODEL_MAX_KEYS = 256
_MODEL_MAX_LIST_ITEMS = 100
_SHELL_MODEL_FACT_FIELDS = frozenset({
    "transport", "outputMerged", "columns", "rows", "outputRevision", "controlAction",
    "outputCallId", "outputComplete", "outputCaptureError",
    "sessionId", "executionStatus", "exitCode", "termination", "truncated", "truncationReason",
    "originalBytes", "omittedBytes", "attemptCount", "escalated", "sandboxed",
    "backgroundProcesses", "leaderExitCode", "background",
    "modelProjectionTruncated", "modelProjectionContinuation",
    "modelProjectionOmittedBytes",
})
_SHELL_RAW_FACT_FIELDS = frozenset(_SHELL_MODEL_FACT_FIELDS - {
    "modelProjectionTruncated", "modelProjectionContinuation",
    "modelProjectionOmittedBytes",
})


def _project_tool_result(
    tool_name: str,
    canonical_result: dict[str, object],
    *,
    set_fields: set[str],
) -> ToolResultProjection:
    data = canonical_result.get("data")
    safe_data = dict(data) if isinstance(data, dict) else {}
    ui_data = safe_data
    if tool_name.startswith(BUNDLED_BROWSER_TOOL_PREFIX) and isinstance(safe_data.get("text"), str):
        raw_text = str(safe_data["text"])
        safe_data["text"] = clean_browser_text(raw_text)
        view = browser_view(raw_text)
        ui_data = {**safe_data, "browser": view} if view is not None else safe_data
    model_data = without_verification_metadata(safe_data)
    assert isinstance(model_data, dict)
    if tool_name == TODO_TOOL_NAME:
        # The user already sees the list and the model wrote it; the one-line
        # summary is enough. The UI result keeps the full list for the tray.
        model_data = {}
    if tool_name in MEMORY_TOOL_NAMES:
        model_result = project_memory_tool_result(tool_name, canonical_result, max_bytes=_MODEL_TOTAL_BYTES)
    elif tool_name in {"run_shell", "write_stdin", "control_shell"}:
        (
            projected,
            model_projection_truncated,
            stream_omitted,
            raw_streams,
        ) = _project_shell_data(model_data)
        if model_projection_truncated:
            _set_shell_projection_markers(projected, stream_omitted)
        model_result = {
            "toolName": _bounded_string(tool_name),
            "outcome": canonical_result.get("outcome"),
            "code": _bounded_string(str(canonical_result.get("code", ""))),
            "summary": _bounded_string(str(canonical_result.get("summary", ""))),
            "data": projected,
            "sideEffectsMayExist": canonical_result.get("sideEffectsMayExist", False),
            "reconciliationRequired": canonical_result.get(
                "reconciliationRequired", False
            ),
        }
        model_result = _fit_shell_serialized_budget(
            model_result,
            raw_streams=raw_streams,
            stream_omitted=stream_omitted,
        )
    else:
        skill_metadata = {}
        if tool_name in {"skill_read", "skill_read_resource"}:
            skill_metadata = _project_skill_metadata(model_data)
        projected = {}
        truncated = False
        budget = _ProjectionBudget()
        for key in sorted(model_data):
            if budget.keys >= _MODEL_MAX_KEYS:
                truncated = True
                break
            budget.keys += 1
            value = model_data[key]
            if key in {"durationMs"}:
                continue
            value, value_truncated = _bounded_projection_value(
                value, budget, depth=1,
                max_string_bytes=(
                    SKILL_READ_PAGE_BYTES
                    if tool_name in {"skill_read", "skill_read_resource"} and key == "content"
                    else _MODEL_STRING_BYTES
                ),
            )
            truncated = truncated or value_truncated
            projected[key] = value
        if truncated:
            projected["truncated"] = True
            projected.setdefault(
                "continuation",
                _continuation(tool_name, projected),
            )
        model_result = {
            "toolName": tool_name,
            "outcome": canonical_result.get("outcome"),
            "code": canonical_result.get("code"),
            "summary": _bounded_string(str(canonical_result.get("summary", ""))),
            "data": projected,
            "sideEffectsMayExist": canonical_result.get("sideEffectsMayExist", False),
            "reconciliationRequired": canonical_result.get(
                "reconciliationRequired", False
            ),
        }
        model_result = _fit_serialized_budget(model_result)
        # Skill discovery metadata has its own 4 KiB allowance. It must not
        # evict a text page or its continuation from the existing 48 KiB budget.
        model_result["data"].update(skill_metadata)
    fingerprint = hashlib.sha256(
        _canonical_json(
            _semantic(canonical_result, set_fields=set_fields)
        ).encode("utf-8")
    ).hexdigest()
    return ToolResultProjection(
        canonical_result=canonical_result,
        model_result=model_result,
        ui_result=ToolUiResult.model_validate({
            "schemaVersion": 1,
            "toolName": tool_name,
            "outcome": str(canonical_result.get("outcome", "error")),
            "code": str(canonical_result.get("code", "unknown")),
            "summary": str(canonical_result.get("summary", "")),
            "data": ui_data,
            "sideEffectsMayExist": canonical_result.get(
                "sideEffectsMayExist", False
            ),
            "reconciliationRequired": canonical_result.get(
                "reconciliationRequired", False
            ),
        }).model_dump(mode="json"),
        log_preview=(
            f"{tool_name}: {canonical_result.get('outcome', 'error')}/"
            f"{canonical_result.get('code', 'unknown')}"
        )[:256],
        progress_fingerprint=fingerprint,
    )


def _project_skill_metadata(data: dict[str, object]) -> dict[str, object]:
    metadata = {
        key: data.pop(key)
        for key in ("skillRoot", "resources", "resourcesTruncated")
        if key in data
    }
    resources = metadata.get("resources")
    if isinstance(resources, list):
        metadata["resources"] = resources[:SKILL_RESOURCE_MAX_ENTRIES]
        if len(resources) > SKILL_RESOURCE_MAX_ENTRIES:
            metadata["resourcesTruncated"] = True
        resources = metadata["resources"]
    while len(_canonical_json(metadata).encode("utf-8")) > SKILL_RESOURCE_METADATA_BYTES:
        metadata["resourcesTruncated"] = True
        if isinstance(resources, list) and resources:
            resources.pop()
        else:
            # Never expose a shortened absolute path as if it were usable.
            metadata.pop("skillRoot", None)
            break
    return metadata


def _project_shell_data(
    safe_data: dict[str, object],
) -> tuple[dict[str, object], bool, dict[str, int], dict[str, str]]:
    projected: dict[str, object] = {}
    model_projection_truncated = False

    for key in (
        "transport", "outputMerged", "columns", "rows", "outputRevision", "controlAction",
        "outputCallId", "outputComplete", "outputCaptureError",
        "sessionId", "executionStatus", "exitCode", "termination", "truncated", "truncationReason",
        "originalBytes", "omittedBytes", "attemptCount", "escalated", "sandboxed",
        "backgroundProcesses", "leaderExitCode", "background",
    ):
        if key not in safe_data:
            continue
        value, value_truncated = _bounded_shell_fact(safe_data[key])
        projected[key] = value
        model_projection_truncated = model_projection_truncated or value_truncated

    stream_omitted: dict[str, int] = {}
    raw_streams: dict[str, str] = {}
    for key in ("stdout", "stderr"):
        if key not in safe_data:
            continue
        raw_value = safe_data[key]
        if isinstance(raw_value, str):
            raw_streams[key] = raw_value
        value, value_truncated, omitted = _bounded_shell_output(raw_value)
        projected[key] = value
        stream_omitted[key] = omitted
        model_projection_truncated = model_projection_truncated or value_truncated

    budget = _ProjectionBudget()
    skipped = _SHELL_RAW_FACT_FIELDS | {"stdout", "stderr", "durationMs"}
    for key in sorted(safe_data):
        if key in skipped:
            continue
        if budget.keys >= _MODEL_MAX_KEYS:
            model_projection_truncated = True
            break
        budget.keys += 1
        value, value_truncated = _bounded_projection_value(
            safe_data[key], budget, depth=1
        )
        projected[key] = value
        model_projection_truncated = model_projection_truncated or value_truncated

    return projected, model_projection_truncated, stream_omitted, raw_streams


def _bounded_shell_fact(value: object) -> tuple[object, bool]:
    if isinstance(value, str):
        bounded = _bounded_string(value)
        return bounded, bounded != value
    return value, False


def _set_shell_projection_markers(
    data: dict[str, object], stream_omitted: dict[str, int]
) -> None:
    streams = tuple(key for key in ("stdout", "stderr") if stream_omitted.get(key, 0) > 0)
    data["modelProjectionTruncated"] = True
    data["modelProjectionContinuation"] = _shell_continuation(streams)
    data["modelProjectionOmittedBytes"] = sum(stream_omitted.values())


def _shell_continuation(streams: tuple[str, ...]) -> str:
    selected = streams or ("stdout", "stderr")
    requests = " and ".join(
        "read_tool_output(callId=<original run_shell provider callId>, "
        f"stream={stream}, fromEnd=true)"
        for stream in selected
    )
    return (
        f"Use {requests} to read the existing completed run_shell output. "
        "If the command is still running, use write_stdin with its sessionId first. Do not rerun the command. Bytes omitted by the raw output limit "
        "cannot be recovered."
    )


def _bounded_shell_output(
    value: object, *, max_bytes: int = _MODEL_SHELL_STREAM_BYTES
) -> tuple[object, bool, int]:
    if not isinstance(value, str):
        return value, False, 0
    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value, False, 0
    marker = _MODEL_OUTPUT_MARKER.encode("utf-8")
    if max_bytes <= 0:
        return "", True, len(encoded)
    if len(marker) >= max_bytes:
        accepted = marker[:max_bytes].decode("utf-8", errors="ignore").encode("utf-8")
        return accepted.decode("utf-8"), True, len(encoded) - len(accepted)

    available = max_bytes - len(marker)
    # Failures and test summaries usually land at the end of the output.
    head_limit = available // 4
    tail_limit = available - head_limit
    head = encoded[:head_limit].decode("utf-8", errors="ignore").encode("utf-8")
    tail = encoded[-tail_limit:].decode("utf-8", errors="ignore").encode("utf-8")
    projected = head.decode("utf-8") + _MODEL_OUTPUT_MARKER + tail.decode("utf-8")
    return projected, True, len(encoded) - len(head) - len(tail)


def _fit_shell_serialized_budget(
    value: dict[str, object],
    *,
    raw_streams: dict[str, str],
    stream_omitted: dict[str, int],
) -> dict[str, object]:
    if len(_canonical_json(value).encode("utf-8")) <= _MODEL_SHELL_TOTAL_BYTES:
        return value

    bounded = dict(value)
    bounded["toolName"] = _bounded_string(str(bounded.get("toolName", "")))
    bounded["code"] = _bounded_string(str(bounded.get("code", "")))
    bounded["summary"] = _bounded_string(str(bounded.get("summary", "")))
    data = dict(bounded.get("data") if isinstance(bounded.get("data"), dict) else {})
    _set_shell_projection_markers(data, stream_omitted)

    critical = _SHELL_MODEL_FACT_FIELDS | {"stdout", "stderr"}
    while len(_canonical_json({**bounded, "data": data}).encode("utf-8")) > _MODEL_SHELL_TOTAL_BYTES:
        candidates = [key for key in data if key not in critical]
        if not candidates:
            break
        key = max(
            candidates,
            key=lambda candidate: len(_canonical_json(data[candidate]).encode("utf-8")),
        )
        data.pop(key, None)

    while len(_canonical_json({**bounded, "data": data}).encode("utf-8")) > _MODEL_SHELL_TOTAL_BYTES:
        summary = bounded.get("summary")
        if not isinstance(summary, str) or not summary:
            break
        encoded = summary.encode("utf-8")
        shortened = encoded[: max(0, len(encoded) // 2)].decode(
            "utf-8", errors="ignore"
        )
        if shortened == summary:
            shortened = summary[:-1]
        bounded["summary"] = shortened

    minimum = max(1_024, len(_MODEL_OUTPUT_MARKER.encode("utf-8")) + 2)
    while len(_canonical_json({**bounded, "data": data}).encode("utf-8")) > _MODEL_SHELL_TOTAL_BYTES:
        candidates = [
            key
            for key in ("stdout", "stderr")
            if isinstance(raw_streams.get(key), str)
            and isinstance(data.get(key), str)
            and len(str(data[key]).encode("utf-8")) > minimum
        ]
        if not candidates:
            break
        key = max(
            candidates,
            key=lambda candidate: len(
                _canonical_json(data[candidate]).encode("utf-8")
            ),
        )
        raw_value = raw_streams[key]
        current = data[key]
        assert isinstance(raw_value, str)
        assert isinstance(current, str)
        current_bytes = len(current.encode("utf-8"))
        target_bytes = max(minimum, current_bytes - max(1, current_bytes // 4))
        bounded_value, _truncated, omitted = _bounded_shell_output(
            raw_value, max_bytes=target_bytes
        )
        if not isinstance(bounded_value, str) or bounded_value == current:
            break
        data[key] = bounded_value
        stream_omitted[key] = omitted
        _set_shell_projection_markers(data, stream_omitted)

    bounded["data"] = data
    return bounded


def _continuation(tool_name: str, data: dict[str, object]) -> str:
    if (
        tool_name in {"search_text", "search_text_wait"}
        and data.get("truncationReason") == "search_running"
        and data.get("sessionId") is not None
    ):
        return f"Continue with search_text_wait using sessionId={data['sessionId']}."
    if tool_name in {"skill_read", "skill_read_resource"}:
        return "Continue the same Skill resource using offset=nextOffset; do not restart at offset=0."
    if tool_name == "read_file":
        return "Use read_file_range to continue with a narrower line range."
    if tool_name == "read_file_range" and data.get("nextLine") is not None:
        return f"Continue at startLine={data['nextLine']}."
    if tool_name in {"list_files", "search_text", "search_text_wait"}:
        return "Refine the path or query to retrieve a smaller result."
    if tool_name == "web_fetch":
        return "Use read_tool_output to page the saved result."
    return "Run a narrower command or request to continue."


class _ProjectionBudget:
    def __init__(self) -> None:
        self.nodes = 0
        self.keys = 0
        self.list_items = 0

    def node(self) -> bool:
        self.nodes += 1
        return self.nodes <= _MODEL_MAX_NODES


def _bounded_string(value: str) -> str:
    encoded = value.encode("utf-8")
    return encoded[:_MODEL_STRING_BYTES].decode("utf-8", errors="ignore")


def _bounded_projection_value(
    value: object, budget: _ProjectionBudget, *, depth: int,
    max_string_bytes: int = _MODEL_STRING_BYTES,
) -> tuple[object, bool]:
    if not budget.node() or depth > _MODEL_MAX_DEPTH:
        return None, True
    if isinstance(value, str):
        encoded = value.encode("utf-8")
        accepted = encoded[:max_string_bytes]
        return (
            accepted.decode("utf-8", errors="ignore"),
            len(accepted) < len(encoded),
        )
    if isinstance(value, dict):
        result: dict[str, object] = {}
        truncated = False
        for key in sorted(value):
            if budget.keys >= _MODEL_MAX_KEYS:
                truncated = True
                break
            budget.keys += 1
            safe_key = _bounded_string(str(key))
            if safe_key != key:
                truncated = True
            child, child_truncated = _bounded_projection_value(
                value[key], budget, depth=depth + 1
            )
            result[safe_key] = child
            truncated = truncated or child_truncated
        return result, truncated
    if isinstance(value, (list, tuple)):
        remaining_items = max(0, _MODEL_MAX_LIST_ITEMS - budget.list_items)
        selected = value[:remaining_items]
        budget.list_items += len(selected)
        result: list[object] = []
        truncated = len(selected) < len(value)
        for child in selected:
            bounded, child_truncated = _bounded_projection_value(
                child, budget, depth=depth + 1
            )
            result.append(bounded)
            truncated = truncated or child_truncated
        return result, truncated
    return value, False


def _fit_serialized_budget(value: dict[str, object]) -> dict[str, object]:
    if len(_canonical_json(value).encode("utf-8")) <= _MODEL_TOTAL_BYTES:
        return value
    bounded = dict(value)
    data = dict(bounded.get("data") if isinstance(bounded.get("data"), dict) else {})
    data["truncated"] = True
    data.setdefault("continuation", "Run a narrower request to continue.")
    for key in sorted(
        (key for key in data if key not in {"truncated", "continuation"}),
        reverse=True,
    ):
        if len(_canonical_json({**bounded, "data": data}).encode("utf-8")) <= _MODEL_TOTAL_BYTES:
            break
        data.pop(key)
    bounded["data"] = data
    if len(_canonical_json(bounded).encode("utf-8")) <= _MODEL_TOTAL_BYTES:
        return bounded
    return {
        "toolName": _bounded_string(str(value.get("toolName", ""))),
        "outcome": "error",
        "code": "TOOL_RESULT_PROJECTION_FAILED",
        "summary": "Tool result could not fit the model projection budget",
        "data": {"truncated": True},
        "sideEffectsMayExist": bool(value.get("sideEffectsMayExist", False)),
        "reconciliationRequired": bool(value.get("reconciliationRequired", False)),
    }


def _semantic(value: object, *, set_fields: set[str], field: str | None = None) -> object:
    if isinstance(value, dict):
        return {
            key: _semantic(child, set_fields=set_fields, field=key)
            for key, child in sorted(value.items())
            if key not in {"durationMs", "duration", "timestamp", "createdAt", "completedAt"}
        }
    if isinstance(value, (list, tuple)):
        normalized = [
            _semantic(child, set_fields=set_fields)
            for child in value
        ]
        return (
            sorted(normalized, key=_canonical_json)
            if field in set_fields
            else normalized
        )
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("non_finite_json_number")
    return value


def _canonical_json(value: object) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
        allow_nan=False,
    )


def _validate_json_numbers(value: object) -> None:
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return
    if isinstance(value, int):
        if abs(value) > 9_007_199_254_740_991:
            raise ValueError("json_integer_out_of_range")
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non_finite_json_number")
        return
    if isinstance(value, dict):
        for key, child in value.items():
            if not isinstance(key, str):
                raise ValueError("json_key_invalid")
            _validate_json_numbers(child)
        return
    if isinstance(value, (list, tuple)):
        for child in value:
            _validate_json_numbers(child)
        return
    raise ValueError("json_value_invalid")
