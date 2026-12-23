"""Non-blocking suggestions. Only a normal, committed ToolResult can be published."""

from __future__ import annotations

import hashlib
from typing import Annotated, ClassVar

from pydantic import Field

from eidos_runtime.models.base import EidosFrozenStrictModel
from eidos_runtime.tools.contracts import result_model
from eidos_runtime.tools.registry import ToolProvenance, ToolRegistryEntry, ToolSpec
from eidos_runtime.tools.workspace import canonical_tool_result


class FollowUp(EidosFrozenStrictModel):
    question: str = Field(min_length=1, max_length=400)
    options: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(
        default_factory=list, max_length=5
    )
    title: str | None = Field(default=None, max_length=80)
    summary: str | None = Field(default=None, max_length=180)


class FollowUpData(EidosFrozenStrictModel):
    SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("proposal",)
    proposal: FollowUp | None = None


class FollowUpAdapter:
    def execute(self, arguments, cancel):
        proposal = FollowUp.model_validate(arguments)
        return canonical_tool_result(
            "suggest_follow_up",
            {
                "outcome": "success",
                "code": "ok",
                "summary": "The question will be shown after your reply. Do not repeat it. Now write the complete reply once.",
                "data": {"proposal": proposal.to_wire_dict(exclude_none=True)},
            },
            data_model=FollowUpData,
        )


def follow_up_entry() -> ToolRegistryEntry:
    spec = ToolSpec(
        name="suggest_follow_up",
        sideEffect="none",
        approvalRequired=False,
        timeoutSeconds=5,
        description=(
            "Before your final answer, optionally attach one next-step question, with zero to five short "
            "possible user replies. Useful for choosing among recommendations or revising a draft. "
            "Call it without any text in the same message. "
            "This does not wait for input, grant permissions or perform actions. "
            "Do not offer routing choices or include internal IDs. Use the user's language. "
            "Optionally supply a concise title and summary of this turn for the activity log."
        ),
        inputSchema=FollowUp.model_json_schema(by_alias=True),
        resultSchema=result_model(FollowUpData).model_json_schema(by_alias=True),
    )
    provenance = ToolProvenance(
        kind="builtin",
        sourceId="eidos.personal",
        sourceVersion="1",
        contentHash=hashlib.sha256(spec.model_dump_json().encode()).hexdigest(),
    )
    return ToolRegistryEntry(
        spec, provenance, FollowUpAdapter(), FollowUp, FollowUpData
    )
