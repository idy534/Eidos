from typing import Literal

from pydantic import Field, StrictInt, StrictStr, model_validator
from pydantic.alias_generators import to_camel

from eidos_runtime.domain.input_reference import (
    MAX_PASTED_TEXT_BYTES, MAX_REFERENCE_TEXT_CHARS, InputReference, InputReferenceId, InputReferenceKind,
)
from eidos_runtime.protocol.schemas import ClosedModel


class InputPrepareRequest(ClosedModel):
    model_config = {"alias_generator": to_camel}
    session_id: StrictStr | None = Field(default=None, alias="sessionId", max_length=128)
    # A draft has no Session yet; its Project locates project Skills.
    project_id: StrictStr | None = Field(default=None, min_length=1, max_length=256)
    origin: Literal["selected", "clipboard"] = "selected"
    kind: InputReferenceKind
    source: StrictStr = Field(min_length=1, max_length=4096)
    label: StrictStr | None = Field(default=None, max_length=512)
    text: StrictStr | None = Field(default=None, max_length=MAX_PASTED_TEXT_BYTES)
    comment: StrictStr | None = Field(default=None, max_length=16384)
    item_ids: list[StrictStr] = Field(default_factory=list, alias='itemIds', max_length=20)
    plugin_id: StrictStr | None = Field(default=None, alias='pluginId', max_length=256)
    start_line: StrictInt | None = Field(default=None, alias='startLine', ge=1)
    end_line: StrictInt | None = Field(default=None, alias='endLine', ge=1)

    @model_validator(mode='after')
    def line_range(self):
        if (self.start_line is None) != (self.end_line is None):
            raise ValueError('both line bounds are required')
        if self.start_line is not None and self.end_line < self.start_line:
            raise ValueError('invalid line range')
        if self.text is not None and self.kind not in {'excerpt', 'text'}:
            raise ValueError('only excerpts and pasted text accept text')
        if self.kind == 'excerpt' and self.text is not None and len(self.text) > MAX_REFERENCE_TEXT_CHARS:
            raise ValueError('excerpt text is too long')
        if self.kind == 'text' and (self.text is None or len(self.text.encode('utf-8')) > MAX_PASTED_TEXT_BYTES):
            raise ValueError('pasted text requires text within the size limit')
        if self.comment is not None and self.kind != 'excerpt':
            raise ValueError('only excerpts accept comment')
        return self


class InputReadRequest(ClosedModel):
    id: InputReferenceId


class InputReadAssetRequest(ClosedModel):
    id: InputReferenceId
    offset: StrictInt = Field(default=0, ge=0, le=32 * 1024 * 1024)


class InputReferenceResponse(ClosedModel):
    reference: InputReference


class InputPreviewResponse(ClosedModel):
    reference: InputReference
    text: StrictStr = Field(max_length=MAX_REFERENCE_TEXT_CHARS)
    comment: StrictStr | None = None
    thumbnail: StrictStr | None = None


class InputReadAssetResponse(ClosedModel):
    id: InputReferenceId
    data: StrictStr
    mime_type: StrictStr = Field(alias="mimeType")
    size_bytes: StrictInt = Field(alias="sizeBytes", ge=0)
    next_offset: StrictInt = Field(alias="nextOffset", ge=0)
    complete: bool


class DraftReadRequest(ClosedModel):
    key: StrictStr = Field(min_length=1, max_length=128)


class DraftWriteRequest(DraftReadRequest):
    text: StrictStr = Field(max_length=65536)
    references: list[InputReferenceId] = Field(default_factory=list, max_length=20)


class DraftResponse(ClosedModel):
    def to_json_value(self):
        return self.model_dump(mode='json', by_alias=True, exclude_none=True)

    text: StrictStr
    references: list[InputReference]
