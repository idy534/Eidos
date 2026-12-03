"""Data-only workflow suite contract."""

import json
from pathlib import Path
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StringConstraints,
    model_validator,
)

MAX_FILE_BYTES = 32 * 1024 * 1024
Identifier = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9_-]{0,79}$")]
ToolName = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,39}$")]


class FixtureModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Reply(FixtureModel):
    arguments: dict[str, JsonValue] = Field(default_factory=dict)
    result: JsonValue
    error: bool = False


class FixtureTool(FixtureModel):
    name: ToolName
    description: str = Field(min_length=1, max_length=4000)
    schema_: dict[str, JsonValue] = Field(alias="inputSchema")
    readOnly: bool = True
    replies: list[Reply] = Field(min_length=1, max_length=100)


class ScriptCall(FixtureModel):
    tool: ToolName
    arguments: dict[str, JsonValue] = Field(default_factory=dict)


class Script(FixtureModel):
    calls: list[ScriptCall] = Field(default_factory=list, max_length=100)
    answer: str = Field(min_length=1, max_length=16000)


class Check(FixtureModel):
    kind: Literal["answer_contains", "tool_succeeded", "tool_not_called"]
    value: str = Field(min_length=1, max_length=2000)


class Case(FixtureModel):
    id: Identifier
    title: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=32000)
    seconds: int = Field(default=180, ge=10, le=1800)
    maxCalls: int = Field(default=20, ge=1, le=120)
    tools: list[FixtureTool] = Field(default_factory=list, max_length=30)
    allowShell: bool = False
    script: Script | None = None
    checks: list[Check] = Field(default_factory=list, max_length=40)
    rubric: str | None = Field(default=None, min_length=1, max_length=12000)
    passThreshold: float = Field(default=0.75, ge=0, le=1)

    @model_validator(mode="after")
    def validate_tools_and_score(self):
        names = {tool.name for tool in self.tools}
        if len(names) != len(self.tools):
            raise ValueError("工具名称重复")
        if names & {"run_shell", "tool_search", "write_stdin", "control_shell"}:
            raise ValueError("模拟工具名称与 Runtime 工具冲突")
        if self.allowShell:
            names.add("run_shell")
        if self.script and any(call.tool not in names for call in self.script.calls):
            raise ValueError("脚本只能调用题目列出的工具")
        if any(
            check.kind != "answer_contains" and check.value not in names
            for check in self.checks
        ):
            raise ValueError("工具检查只能引用题目列出的工具")
        if not (self.checks or self.rubric):
            raise ValueError("题目需要规则或评分标准")
        return self


class Suite(FixtureModel):
    version: Literal[1]
    name: Identifier
    cases: list[Case] = Field(min_length=1, max_length=200)

    @model_validator(mode="after")
    def validate_cases(self):
        if len({case.id for case in self.cases}) != len(self.cases):
            raise ValueError("题目编号重复")
        return self


def read_bytes(path: Path) -> bytes:
    with path.open("rb") as stream:
        data = stream.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise ValueError(f"文件超过评测读取上限 {path.name}")
    return data


def read_json(path: Path):
    return json.loads(read_bytes(path))


def save_json(path: Path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)
