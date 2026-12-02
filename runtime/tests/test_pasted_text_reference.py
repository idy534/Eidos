"""Long pasted text is a session reference: whole in its own Run, previewed later."""
from __future__ import annotations

import json
from pathlib import Path
import threading
from types import SimpleNamespace

from pydantic import ValidationError
import pytest

from eidos_runtime.application.input_context import InputContextApplication
from eidos_runtime.context import builder as builder_module
from eidos_runtime.context.builder import ContextBuilder
from eidos_runtime.context.input_references import pasted_text_inline_limit
from eidos_runtime.context.tokens import estimate_text_tokens
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.input_reference import MAX_PASTED_TEXT_BYTES, MAX_REFERENCE_TEXT_CHARS, InputReference, InputSnapshot
from eidos_runtime.persistence.input_context import InputContextRepository
from eidos_runtime.protocol.input_context import InputPrepareRequest, InputPreviewResponse, InputReadRequest
from eidos_runtime.tools.read_tool_output import read_tool_output_entry


@pytest.fixture
def setup(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    extensions = SimpleNamespace(
        list_skills=lambda: SimpleNamespace(skills=()),
        list_plugins=lambda: SimpleNamespace(plugins=()),
        list_mcp_servers=lambda: SimpleNamespace(servers=()),
    )
    try:
        yield store, InputContextApplication(store, extensions, lambda value: value), str(session["id"])
    finally:
        store.close()


def _paste(application: InputContextApplication, session_id: str, text: str, label: str | None = "粘贴文本 1.txt") -> InputReference:
    return application.prepare(InputPrepareRequest(
        sessionId=session_id, kind="text", source="clipboard:text", origin="clipboard", text=text,
        **({"label": label} if label else {}),
    )).reference


def _section(context: list[dict[str, object]], reference: InputReference) -> str:
    return str(next(item for item in context if item.get("sectionId") == f"input-reference:{reference.id}")["content"])


def _read(store: SessionStore, run_id: str, arguments: dict[str, object]) -> dict[str, object]:
    return read_tool_output_entry(store, run_id).adapter.execute(arguments, threading.Event())


def test_prepare_keeps_pasted_text_as_a_bounded_content_reference(setup):
    store, application, session_id = setup
    text = "第一行\n" + "x" * 70_000
    reference = _paste(application, session_id, text, label=None)

    assert (reference.kind, reference.source, reference.status, reference.label) == (
        "text", "clipboard:text", "content", "粘贴文本.txt")
    assert reference.size == len(text.encode())
    assert InputContextRepository(store.database).read(reference.id).text == text
    preview = application.read(InputReadRequest(id=reference.id)).text
    assert len(preview) == MAX_REFERENCE_TEXT_CHARS and preview.startswith("第一行\n") and preview.endswith("完整内容已保存]")
    # The same text and label resolve to the same saved reference.
    assert _paste(application, session_id, text, label=None).id == reference.id


def test_prepare_rejects_blank_oversized_and_misplaced_text(setup):
    _store, application, session_id = setup
    with pytest.raises(Exception, match="引用不可用"):
        _paste(application, session_id, " \n\t")
    with pytest.raises(ValidationError):
        InputPrepareRequest(kind="text", source="clipboard:text", text="界" * (MAX_PASTED_TEXT_BYTES // 3 + 1))
    with pytest.raises(ValidationError):
        InputPrepareRequest(kind="text", source="clipboard:text")
    with pytest.raises(ValidationError):
        InputPrepareRequest(kind="file", source="/tmp/a.txt", text="not pasted")
    with pytest.raises(ValidationError):
        InputPrepareRequest(kind="excerpt", source="session:x:selection", text="x" * 65_537)


def test_protocol_uses_the_shared_input_fixture():
    fixture = json.loads((Path(__file__).parents[2] / "protocol/fixtures/input-context-v1.json").read_text(encoding="utf-8"))
    for request in fixture["validRequests"]:
        InputPrepareRequest.model_validate(request)
    for request in fixture["invalidRequests"]:
        with pytest.raises(ValidationError):
            InputPrepareRequest.model_validate(request)
    assert InputPreviewResponse.model_validate(fixture["pastedPreview"]).reference.kind == "text"
    over_range = InputPreviewResponse.model_validate(fixture["overRangePreview"])
    assert over_range.over_range is True and over_range.to_json_value() == fixture["overRangePreview"]


def test_other_reference_kinds_keep_the_previous_text_bound():
    reference = InputReference(id="a" * 64, kind="excerpt", label="摘录", source="s", sha256="b" * 64,
                               status="content", size=1)
    with pytest.raises(ValidationError):
        InputSnapshot(reference=reference, text="x" * 65_537)


def test_pasted_text_is_whole_in_its_own_run_and_previewed_afterwards(setup):
    store, application, session_id = setup
    lines = [f"line {number}" for number in range(1, 301)]
    text = "\n".join(lines)
    reference = _paste(application, session_id, text)
    first, user = store.create_run(session_id, "请总结这份日志", references=[reference])

    current = _section(ContextBuilder(store).build(first["id"]).model_context, reference)
    assert current.endswith(text)
    assert "read_tool_output" not in current

    store.fail_run(first["id"], "fixture")
    second, _ = store.create_run(session_id, "再看一下第 250 行")
    later = _section(ContextBuilder(store).build(second["id"]).model_context, reference)
    assert "line 1\n" in later and "line 20\n…" in later
    assert "line 21" not in later and "line 250" not in later
    assert "300 lines" in later and "earlier turn" in later
    assert f"read_tool_output(callId='{user['id']}', stream='context', reference=1)" in later
    assert reference.sha256 not in later and reference.id not in later


def test_pasted_text_over_the_inline_budget_is_previewed_in_its_own_run(setup, monkeypatch):
    store, application, session_id = setup
    monkeypatch.setattr(builder_module, "pasted_text_inline_limit", lambda *_: 16)
    reference = _paste(application, session_id, "word " * 400)
    run, user = store.create_run(session_id, "处理附件", references=[reference])

    section = _section(ContextBuilder(store).build(run["id"]).model_context, reference)
    assert "larger than this request's remaining inline budget" in section
    assert f"callId='{user['id']}'" in section
    assert len(section.encode()) < 3 * 1024


def test_current_pasted_texts_share_the_inline_budget(setup, monkeypatch):
    store, application, session_id = setup
    first_text = "first " * 200
    second_text = "second " * 200
    budget = max(estimate_text_tokens(first_text), estimate_text_tokens(second_text))
    monkeypatch.setattr(builder_module, "pasted_text_inline_limit", lambda *_: budget)
    first = _paste(application, session_id, first_text)
    second = _paste(application, session_id, second_text, label="粘贴文本 2.txt")
    run, user = store.create_run(session_id, "处理附件", references=[first, second])

    context = ContextBuilder(store).build(run["id"]).model_context
    assert _section(context, first).endswith(first_text)
    assert f"callId='{user['id']}', stream='context', reference=2" in _section(context, second)
    assert pasted_text_inline_limit(12_000, 8_000) == 1_000


def test_read_tool_output_pages_the_saved_pasted_text(setup):
    store, application, session_id = setup
    excerpt = application.prepare(InputPrepareRequest(
        sessionId=session_id, kind="excerpt", source=f"session:{session_id}:selection", text="摘录内容",
    )).reference
    text = "".join(f"{number:05d} 日志内容\n" for number in range(4000))
    pasted = _paste(application, session_id, text)
    first, user = store.create_run(session_id, "看日志", references=[excerpt, pasted])
    store.fail_run(first["id"], "fixture")
    run, _ = store.create_run(session_id, "继续")

    collected, offset = "", 0
    while True:
        page = _read(store, run["id"], {"callId": user["id"], "stream": "context", "reference": 2, "offsetBytes": offset})
        assert page["outcome"] == "success"
        collected += page["data"]["content"]
        offset = page["data"]["nextOffset"]
        if not page["data"]["hasMoreAfter"]:
            break
    assert collected == text
    assert page["data"]["totalBytes"] == len(text.encode())

    # Message text, other kinds, missing positions and non-context streams stay unchanged or refused.
    assert _read(store, run["id"], {"callId": user["id"], "stream": "context"})["data"]["content"] == "看日志"
    assert _read(store, run["id"], {"callId": user["id"], "stream": "context", "reference": 1})["code"] == "tool_output_not_available"
    assert _read(store, run["id"], {"callId": user["id"], "stream": "context", "reference": 3})["code"] == "tool_output_not_available"
    assert _read(store, run["id"], {"callId": user["id"], "stream": "result", "reference": 2})["code"] == "invalid_arguments"


def test_read_tool_output_does_not_read_pasted_text_of_another_session(setup):
    store, application, session_id = setup
    reference = _paste(application, session_id, "仅属于原会话的文本")
    _run, user = store.create_run(session_id, "原会话", references=[reference])
    other = store.create_session(store.read_session(session_id)["workspaceRoot"])
    other_run, _ = store.create_run(other["id"], "另一个会话")

    page = _read(store, other_run["id"], {"callId": user["id"], "stream": "context", "reference": 1})
    assert page["outcome"] == "error"
    page = _read(store, other_run["id"], {
        "callId": user["id"], "stream": "context", "reference": 1, "sessionId": session_id,
    })
    assert page["code"] == "invalid_arguments"
