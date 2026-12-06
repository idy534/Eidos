from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.application.input_context import InputContextApplication
from eidos_runtime.context.builder import ContextBuilder
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.protocol.input_context import (
    DraftReadRequest,
    DraftWriteRequest,
    InputPrepareRequest,
    InputReadRequest,
)


def _application(
    tmp_path: Path,
    extensions: object | None = None,
) -> tuple[SessionStore, InputContextApplication, str, Path]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    extension_api = extensions or SimpleNamespace(
        list_skills=lambda _workspace=None: SimpleNamespace(skills=()),
        list_plugins=lambda: SimpleNamespace(plugins=()),
        list_mcp_servers=lambda: SimpleNamespace(servers=()),
    )
    application = InputContextApplication(store, extension_api, lambda value: value)
    return store, application, str(session["id"]), workspace


@pytest.mark.parametrize('newline', ['\n', '\r\n'])
def test_text_file_selection_is_persisted_and_read_with_line_bounds(
    tmp_path: Path, newline: str,
) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        source = workspace / "notes.txt"
        source.write_bytes(newline.join(('one', 'two', 'three', '')).encode('utf-8'))

        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="file",
            source=str(source),
            startLine=2,
            endLine=3,
        ))
        preview = application.read(InputReadRequest(id=prepared.reference.id))

        assert prepared.reference.kind == "file"
        assert prepared.reference.status == "content"
        assert prepared.reference.label == "notes.txt:2-3"
        assert preview.text == newline.join(('two', 'three', ''))
        assert preview.reference == prepared.reference
    finally:
        store.close()


def test_same_named_files_remain_distinct_after_a_run_and_restart(tmp_path: Path) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        sources = [workspace / name / "SKILL.md" for name in ("docx", "pptx")]
        # The contents deliberately match: the source path must distinguish them.
        for source in sources:
            source.parent.mkdir()
            source.write_bytes(b"Shared instructions\n")
        first = application.prepare(InputPrepareRequest(
            sessionId=session_id, kind="file", source=str(sources[0]),
        )).reference
        store.create_run(session_id, "Translate this file", references=[first])
        store.close()
        store = SessionStore(tmp_path / "data")
        store.initialize()
        application = InputContextApplication(store, SimpleNamespace(), lambda value: value)

        second = application.prepare(InputPrepareRequest(
            sessionId=session_id, kind="file", source=str(sources[1]),
        )).reference

        assert first.label == second.label == "SKILL.md"
        assert first.id != second.id
        assert first.sha256 == second.sha256
        for reference, source in zip((first, second), sources, strict=True):
            preview = application.read(InputReadRequest(id=reference.id))
            assert preview.reference.source == str(source)
            assert preview.text == "Shared instructions\n"
    finally:
        store.close()


@pytest.mark.parametrize("with_session", [False, True])
def test_data_directory_skill_file_is_protected(
    tmp_path: Path, with_session: bool,
) -> None:
    store, application, session_id, _workspace = _application(tmp_path)
    try:
        source = tmp_path / "data" / "skills" / ".system" / "docx" / "SKILL.md"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text("Protected instructions\n", encoding="utf-8")
        with pytest.raises(ApplicationError) as error:
            application.prepare(InputPrepareRequest(
                sessionId=session_id if with_session else None,
                kind="file", source=str(source),
            ))
        assert error.value.code == "WORKSPACE_SENSITIVE_PATH"
    finally:
        store.close()


def test_directory_selection_is_location_only_and_bounded(tmp_path: Path) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        for index in range(201):
            (workspace / f"file-{index:03d}.txt").write_text(str(index), encoding="utf-8")

        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="directory",
            source=str(workspace),
        ))
        preview = application.read(InputReadRequest(id=prepared.reference.id))

        assert prepared.reference.status == "location"
        assert "未读取子文件内容" in preview.text
        assert "…目录摘要仅包含前 200 项" in preview.text
        assert "file-000.txt" in preview.text
    finally:
        store.close()


@pytest.mark.parametrize(('kind', 'origin'), [('file', 'selected'), ('image', 'clipboard')])
def test_image_selection_returns_a_bounded_thumbnail(tmp_path: Path, kind: str, origin: str) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        source = workspace / "项目 截图.png"
        Image.new("RGB", (2, 3), "red").save(source, format="PNG")

        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind=kind,
            source=str(source),
            origin=origin,
        ))
        preview = application.read(InputReadRequest(id=prepared.reference.id))

        assert prepared.reference.kind == "image"
        assert prepared.reference.source == ("clipboard:image" if origin == "clipboard" else str(source.resolve()))
        assert prepared.reference.status == "content"
        assert prepared.reference.size > 0
        assert preview.thumbnail is not None
        assert preview.thumbnail.startswith("data:image/jpeg;base64,")
    finally:
        store.close()


def test_excerpt_and_draft_round_trip_deduplicates_references(tmp_path: Path) -> None:
    store, application, session_id, _workspace = _application(tmp_path)
    try:
        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="excerpt",
            source="session:selection",
            text="Selected text",
        ))
        written = application.write_draft(DraftWriteRequest(
            key=session_id,
            text="Keep this draft",
            references=[prepared.reference.id, prepared.reference.id],
        ))
        restored = application.read_draft(DraftReadRequest(key=session_id))

        assert written.text == "Keep this draft"
        assert [value.id for value in written.references] == [prepared.reference.id]
        assert restored == written

        application.write_draft(DraftWriteRequest(key=session_id, text="", references=[]))
        assert application.read_draft(DraftReadRequest(key=session_id)).references == []
    finally:
        store.close()


def test_selection_validation_rejects_changed_skill_content(tmp_path: Path) -> None:
    skill = SimpleNamespace(
        qualified_id="user:demo",
        available=True,
        enabled=True,
        name="Demo",
        description="A demo skill",
        content_hash="a" * 64,
    )
    extensions = SimpleNamespace(
        list_skills=lambda _workspace=None: SimpleNamespace(skills=(skill,)),
        list_plugins=lambda: SimpleNamespace(plugins=()),
        list_mcp_servers=lambda: SimpleNamespace(servers=()),
    )
    store, application, session_id, _workspace = _application(tmp_path, extensions)
    try:
        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="skill",
            source="user:demo",
        ))
        snapshot = application.repository.read(prepared.reference.id)
        skill.content_hash = "b" * 64

        with pytest.raises(ApplicationError) as error:
            application.validate_selections([snapshot])
        assert error.value.code == "INVALID_STATE"
    finally:
        store.close()


def test_project_skill_selection_reads_the_session_or_draft_project_workspace(tmp_path: Path) -> None:
    seen: list[Path | None] = []
    skill = SimpleNamespace(
        qualified_id="project:deploy", available=True, enabled=True,
        name="deploy", description="Deploy", content_hash="a" * 64,
    )

    def list_skills(workspace: Path | None = None) -> SimpleNamespace:
        seen.append(workspace)
        return SimpleNamespace(skills=(skill,) if workspace is not None else ())

    extensions = SimpleNamespace(
        list_skills=list_skills,
        list_plugins=lambda: SimpleNamespace(plugins=()),
        list_mcp_servers=lambda: SimpleNamespace(servers=()),
    )
    store, _unused, session_id, workspace = _application(tmp_path, extensions)
    try:
        application = InputContextApplication(
            store, extensions, lambda value: value,
            skill_workspace=lambda session, project: (
                workspace if session == session_id or project == "project-1" else None
            ),
        )
        drafted = application.prepare(InputPrepareRequest(
            projectId="project-1", kind="skill", source="project:deploy",
        ))
        # The Run of the created Session rechecks it against that Session.
        application.validate_selections([application.repository.read(drafted.reference.id)], session_id)
        with pytest.raises(ApplicationError):
            application.prepare(InputPrepareRequest(kind="skill", source="project:deploy"))

        assert seen == [workspace, workspace, None]
    finally:
        store.close()


def test_context_builder_projects_current_input_reference(tmp_path: Path) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        source = workspace / "prompt.txt"
        source.write_text("Use this context.\n", encoding="utf-8")
        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="file",
            source=str(source),
        ))
        run, _item = store.create_run(
            session_id,
            "Review the attached context.",
            references=[prepared.reference],
        )

        context = ContextBuilder(store).build(run["id"])
        reference_items = [
            item for item in context.model_context
            if item.get("sectionId") == f"input-reference:{prepared.reference.id}"
        ]

        assert len(reference_items) == 1
        assert "Use this context." in reference_items[0]["content"]
        assert prepared.reference.sha256 not in reference_items[0]["content"]
    finally:
        store.close()


def test_clipboard_webp_named_jpg_is_pasted_as_png(tmp_path: Path) -> None:
    store, application, session_id, _workspace = _application(tmp_path)
    try:
        source = tmp_path / "paste" / "copied.jpg"
        source.parent.mkdir()
        Image.new("RGBA", (4, 5), (255, 0, 0, 128)).save(source, format="WEBP")

        prepared = application.prepare(InputPrepareRequest(
            sessionId=session_id, kind="image", source=str(source), origin="clipboard",
        ))
        preview = application.read(InputReadRequest(id=prepared.reference.id))

        assert prepared.reference.kind == "image"
        assert prepared.reference.source == "clipboard:image"
        assert preview.thumbnail is not None
        snapshot = application.repository.read(prepared.reference.id)
        assert snapshot.mime == "image/png"
    finally:
        store.close()


def test_selected_webp_named_jpg_stays_rejected_with_a_logged_reason(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        source = workspace / "secret-name.jpg"
        Image.new("RGB", (4, 5), "red").save(source, format="WEBP")

        with caplog.at_level("WARNING", logger="eidos.input"), pytest.raises(ApplicationError) as error:
            application.prepare(InputPrepareRequest(sessionId=session_id, kind="file", source=str(source)))

        assert error.value.code == "INVALID_PARAMS"
        assert "reason=invalid_image" in caplog.text
        assert "secret-name" not in caplog.text
    finally:
        store.close()


def test_clipboard_rejects_formats_that_are_not_converted(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    store, application, session_id, _workspace = _application(tmp_path)
    try:
        source = tmp_path / "paste.png"
        Image.new("RGB", (4, 5), "red").save(source, format="ICO")

        with caplog.at_level("WARNING", logger="eidos.input"), pytest.raises(ApplicationError) as error:
            application.prepare(InputPrepareRequest(
                sessionId=session_id, kind="image", source=str(source), origin="clipboard",
            ))

        assert error.value.code == "INVALID_PARAMS"
        assert "reason=unsupported_image_format" in caplog.text
    finally:
        store.close()


def test_missing_file_logs_errno_without_the_path(
    tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        with caplog.at_level("WARNING", logger="eidos.input"), pytest.raises(ApplicationError):
            application.prepare(InputPrepareRequest(
                sessionId=session_id, kind="file", source=str(workspace / "gone-name.png"),
            ))

        assert "reason=ENOENT" in caplog.text
        assert "gone-name" not in caplog.text
    finally:
        store.close()


def test_excerpt_comment_round_trip_and_model_context_projection(tmp_path: Path) -> None:
    store, application, session_id, workspace = _application(tmp_path)
    try:
        plain = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="excerpt",
            source=f"session:{session_id}:item:m1:0-10",
            label="Selected text",
            text="Selected text",
        ))
        annotated = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="excerpt",
            source=f"session:{session_id}:item:m1:0-10",
            label="Selected text",
            text="Selected text",
            comment="Focus on this branch only",
        ))
        whitespace_only = application.prepare(InputPrepareRequest(
            sessionId=session_id,
            kind="excerpt",
            source=f"session:{session_id}:item:m1:0-10",
            label="Selected text",
            text="Selected text",
            comment="   \n  ",
        ))

        assert plain.reference.id != annotated.reference.id
        assert whitespace_only.reference.id == plain.reference.id
        assert application.read(InputReadRequest(id=plain.reference.id)).comment is None

        preview = application.read(InputReadRequest(id=annotated.reference.id))
        assert preview.text == "Selected text"
        assert preview.comment == "Focus on this branch only"

        application.write_draft(DraftWriteRequest(
            key=session_id,
            text="Please explain",
            references=[annotated.reference.id],
        ))
        restored = application.read_draft(DraftReadRequest(key=session_id))
        assert [ref.id for ref in restored.references] == [annotated.reference.id]

        run, _item = store.create_run(
            session_id,
            "Please explain",
            references=[annotated.reference],
        )
        context = ContextBuilder(store).build(run["id"])
        reference_items = [
            item for item in context.model_context
            if item.get("sectionId") == f"input-reference:{annotated.reference.id}"
        ]
        assert len(reference_items) == 1
        assert "Selected text:\nSelected text" in reference_items[0]["content"]
        assert "User comment on this selection:\nFocus on this branch only" in reference_items[0]["content"]

        with pytest.raises(ValueError, match="only excerpts accept comment"):
            InputPrepareRequest(
                sessionId=session_id,
                kind="file",
                source=str(workspace / "a.txt"),
                comment="not allowed",
            )
    finally:
        store.close()


def test_history_reference_rejects_empty_and_missing_sessions_with_specific_messages(tmp_path: Path) -> None:
    store, application, session_id, _workspace = _application(tmp_path)
    try:
        with pytest.raises(ApplicationError) as empty_error:
            application.prepare(InputPrepareRequest(
                sessionId=session_id,
                kind="history",
                source=session_id,
            ))
        assert empty_error.value.code == "INVALID_PARAMS"
        assert str(empty_error.value) == "该会话暂无可引用的对话内容。"

        with pytest.raises(ApplicationError) as missing_error:
            application.prepare(InputPrepareRequest(
                sessionId=session_id,
                kind="history",
                source="missing-session-id",
            ))
        assert missing_error.value.code == "INVALID_PARAMS"
        assert str(missing_error.value) == "会话不存在或已被删除。"
    finally:
        store.close()
