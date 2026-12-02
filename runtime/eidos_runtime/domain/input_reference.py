"""Immutable user-selected input, separate from tool permissions and instructions."""
from typing import Annotated, Literal

from pydantic import Field, StrictStr, model_validator

from eidos_runtime.domain.agents import AgentDefinition
from eidos_runtime.models import EidosFrozenStrictModel


InputReferenceId = Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{64}$")]
InputReferenceKind = Literal['file', 'directory', 'image', 'skill', 'mcp', 'plugin', 'history', 'excerpt', 'agent', 'text']

MAX_REFERENCE_TEXT_CHARS = 65536
# A file reference whose text (or selected line range) exceeds this range keeps
# only its location and version; the model reads the file when it needs it.
MAX_FILE_REFERENCE_CHARS = 20_000
# Long pasted text is kept as a session reference instead of message text. The
# JSON-RPC line limit (1 MiB) bounds one prepare request; Desktop also checks
# the escaped request size before sending it.
MAX_PASTED_TEXT_BYTES = 512 * 1024
PASTED_TEXT_SOURCE = 'clipboard:text'


class InputReference(EidosFrozenStrictModel):
    id: InputReferenceId
    kind: InputReferenceKind
    label: str = Field(min_length=1, max_length=512)
    source: str = Field(max_length=4096)
    sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    status: Literal['content', 'location', 'selection']
    size: int = Field(ge=0, le=10 * 1024 * 1024)


class InputSnapshot(EidosFrozenStrictModel):
    reference: InputReference
    text: str = Field(default='', max_length=MAX_PASTED_TEXT_BYTES)
    comment: str | None = Field(default=None, max_length=16384)
    image: str | None = Field(default=None, max_length=14 * 1024 * 1024)
    mime: Literal['image/png', 'image/jpeg'] | None = None
    image_token_estimate: int = Field(default=0, ge=0, le=1000000)
    selection_id: str | None = Field(default=None, max_length=512)
    plugin_id: str | None = Field(default=None, max_length=256)
    agent_definition: AgentDefinition | None = None
    # Set when a file exceeded the referable range and only its location was
    # kept. Omitted while false so earlier snapshots keep their stored shape.
    over_range: bool = Field(default=False, exclude_if=lambda value: not value)

    @model_validator(mode='after')
    def bounded_text(self) -> 'InputSnapshot':
        if self.reference.kind == 'text':
            if len(self.text.encode('utf-8')) > MAX_PASTED_TEXT_BYTES:
                raise ValueError('pasted text exceeds its limit')
        elif len(self.text) > MAX_REFERENCE_TEXT_CHARS:
            raise ValueError('reference text exceeds its limit')
        return self


class InputDraft(EidosFrozenStrictModel):
    text: str = Field(default='', max_length=65536)
    references: tuple[InputReference, ...] = Field(default=(), max_length=20)
