from __future__ import annotations

import pytest

from eidos_runtime.workspace.codex_patch import (
    AddFile,
    DeleteFile,
    PatchError,
    UpdateFile,
    apply_update,
    parse_patch,
)


def test_parse_add_update_delete_and_move_actions_in_source_order() -> None:
    actions = parse_patch(
        "*** Begin Patch\n"
        "*** Add File: src/new.py\n"
        "+first\n"
        "+second\n"
        "*** Update File: src/old.py\n"
        "*** Move to: generated/old.py\n"
        "@@\n"
        "-old\n"
        "+new\n"
        "*** Delete File: obsolete.py\n"
        "*** End Patch"
    )

    assert [type(action) for action in actions] == [AddFile, UpdateFile, DeleteFile]
    assert actions[0].path == "src/new.py"
    assert actions[0].content == "first\nsecond\n"
    assert actions[1].path == "src/old.py"
    assert actions[1].move_to == "generated/old.py"
    assert actions[1].chunks[0].old_lines == ("old",)
    assert actions[1].chunks[0].new_lines == ("new",)
    assert actions[2].path == "obsolete.py"


def test_parse_move_only_update_without_change_chunks() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: old.txt\n"
        "*** Move to: nested/new.txt\n"
        "*** End Patch"
    )[0]

    assert isinstance(action, UpdateFile)
    assert action.move_to == "nested/new.txt"
    assert action.chunks == ()
    assert apply_update("unchanged", action) == "unchanged"


def test_update_supports_bare_and_context_headers_with_multiple_chunks() -> None:
    actions = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: events.ts\n"
        "@@\n"
        "-first\n"
        "+start\n"
        "@@ function handle()\n"
        "-old\n"
        "+new\n"
        "*** End Patch"
    )

    updated = apply_update("first\nfunction handle()\nold\nlast\n", actions[0])
    assert updated == "start\nfunction handle()\nnew\nlast\n"


def test_update_supports_bare_first_change_without_context_header() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "-old\n"
        "+new\n"
        "*** End Patch"
    )[0]

    assert isinstance(action, UpdateFile)
    assert action.chunks[0].context is None
    assert apply_update("before\nold\nafter\n", action) == "before\nnew\nafter\n"


def test_update_preserves_marker_text_in_space_prefixed_context_lines() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        " *** End Patch\n"
        "+new\n"
        "*** End Patch"
    )[0]

    assert isinstance(action, UpdateFile)
    assert action.chunks[0].old_lines == ("*** End Patch",)
    assert action.chunks[0].new_lines == ("*** End Patch", "new")


def test_parse_normalizes_crlf_patch_input_and_preserves_unicode_lines() -> None:
    patch = "\r\n".join(
        [
            "*** Begin Patch",
            "*** Add File: 文档/新文件.txt",
            "+你好，世界 🌍",
            "*** Update File: src/文件.py",
            "*** Move to: src/已移动.py",
            "@@ 函数 😀",
            "-旧值",
            "+新值",
            "*** End of File",
            "*** Delete File: 删除.txt",
            "*** End Patch",
        ]
    ) + "\r\n"

    actions = parse_patch(patch)

    assert [type(action) for action in actions] == [AddFile, UpdateFile, DeleteFile]
    assert actions[0].path == "文档/新文件.txt"
    assert actions[0].content == "你好，世界 🌍\n"
    assert actions[1].path == "src/文件.py"
    assert actions[1].move_to == "src/已移动.py"
    assert actions[1].chunks[0].context == "函数 😀"
    assert actions[1].chunks[0].old_lines == ("旧值",)
    assert actions[1].chunks[0].new_lines == ("新值",)
    assert actions[1].chunks[0].is_end_of_file is True
    assert actions[2].path == "删除.txt"


def test_parse_trims_outer_patch_whitespace() -> None:
    actions = parse_patch(
        "\n  *** Begin Patch  \n"
        "*** Delete File: obsolete.txt\n"
        "  *** End Patch  \n"
    )

    assert actions == [DeleteFile(path="obsolete.txt")]


def test_parse_rejects_patch_without_file_hunks() -> None:
    with pytest.raises(PatchError) as raised:
        parse_patch("*** Begin Patch\n*** End Patch")

    assert raised.value.code == "patch_format_error"
    assert raised.value.line_number is not None


def test_parse_patch_builds_canonical_multifile_unicode_patch() -> None:
    encoded = '*** Begin Patch\n*** Add File: 文档/新文件.txt\n+你好\n+\n+世界\n*** Update File: src/旧.py\n*** Move to: src/新.py\n@@ 函数 😀\n-旧值\n+新值\n*** End of File\n*** Delete File: 删除.txt\n*** End Patch'
    assert "\r" not in encoded
    assert [type(action) for action in parse_patch(encoded)] == [
        AddFile,
        UpdateFile,
        DeleteFile,
    ]


def test_parse_patch_preserves_empty_add_file_without_a_plus_line() -> None:
    encoded = '*** Begin Patch\n*** Add File: empty.txt\n*** End Patch'
    assert parse_patch(encoded)[0].content == ""


def test_parse_preserves_trailing_space_in_file_path() -> None:
    encoded = '*** Begin Patch\n*** Add File: a \n+x\n*** End Patch'
    assert parse_patch(encoded)[0].path == "a "


def test_apply_update_supports_pure_insertion() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "+tail\n"
        "*** End Patch"
    )[0]

    assert isinstance(action, UpdateFile)
    assert action.chunks[0].old_lines == ()
    assert action.chunks[0].new_lines == ("tail",)
    assert apply_update("head\n", action) == "head\ntail\n"


def test_apply_update_supports_pure_deletion() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "-remove\n"
        "*** End Patch"
    )[0]

    assert isinstance(action, UpdateFile)
    assert action.chunks[0].old_lines == ("remove",)
    assert action.chunks[0].new_lines == ()
    assert apply_update("keep\nremove\n", action) == "keep\n"


def test_parse_rejects_end_of_file_before_last_chunk() -> None:
    with pytest.raises(PatchError):
        parse_patch(
            "*** Begin Patch\n*** Update File: notes.txt\n@@\n-first\n+one\n"
            "*** End of File\n@@\n-second\n+two\n*** End Patch\n"
        )


def test_end_of_file_requires_the_last_chunk_lines_at_file_end() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: app.py\n"
        "@@\n"
        "-three\n"
        "+THREE\n"
        "*** End of File\n"
        "*** End Patch"
    )[0]

    assert action.chunks[0].is_end_of_file is True
    assert apply_update("one\ntwo\nthree\n", action) == "one\ntwo\nTHREE\n"

    with pytest.raises(PatchError) as raised:
        apply_update("three\none\n", action)
    assert raised.value.code == "patch_context_mismatch"
    assert raised.value.target_path == "app.py"
    assert "Failed to find expected lines in app.py" in raised.value.message


def test_context_and_expected_line_errors_are_actionable() -> None:
    context_action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: events.ts\n"
        "@@ missing context\n"
        "-old\n"
        "+new\n"
        "*** End Patch"
    )[0]
    with pytest.raises(PatchError) as context_error:
        apply_update("actual\n", context_action)
    assert context_error.value.code == "patch_context_mismatch"
    assert context_error.value.target_path == "events.ts"
    assert context_error.value.message == (
        "Failed to find context 'missing context' in events.ts"
    )

    expected_action = parse_patch(
        "*** Begin Patch\n*** Update File: events.ts\n@@\n-old\n+new\n*** End Patch"
    )[0]
    with pytest.raises(PatchError) as expected_error:
        apply_update("actual\n", expected_action)
    assert (
        expected_error.value.message
        == "Failed to find expected lines in events.ts:\nold"
    )


def test_matching_prefers_forward_order_and_allows_unique_out_of_order_chunks() -> None:
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "-first\n"
        "+FIRST\n"
        "@@\n"
        "-second\n"
        "+SECOND\n"
        "*** End Patch"
    )[0]
    assert apply_update("first\nsecond\n", action) == "FIRST\nSECOND\n"

    # Unique, non-overlapping out-of-order chunks succeed via whole-file fallback.
    out_of_order = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "-second\n"
        "+SECOND\n"
        "@@\n"
        "-first\n"
        "+FIRST\n"
        "*** End Patch"
    )[0]
    assert apply_update("first\nsecond\n", out_of_order) == "FIRST\nSECOND\n"

    # Ambiguous out-of-order chunks still fail closed.
    ambiguous_out_of_order = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "-tail\n"
        "+TAIL\n"
        "@@\n"
        "-dup\n"
        "+DUP\n"
        "*** End Patch"
    )[0]
    with pytest.raises(PatchError) as ambiguous_error:
        apply_update("dup\nmiddle\ndup\ntail\n", ambiguous_out_of_order)
    assert ambiguous_error.value.code == "patch_context_mismatch"
    assert ambiguous_error.value.hint is not None
    assert "Multiple tolerant matches found" in ambiguous_error.value.hint

    # Overlapping chunks still fail closed.
    overlapping = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: notes.txt\n"
        "@@\n"
        "-alpha\n"
        "-beta\n"
        "+ALPHA\n"
        "+BETA\n"
        "@@\n"
        "-beta\n"
        "+BETA2\n"
        "*** End Patch"
    )[0]
    with pytest.raises(PatchError, match="Failed to find expected lines"):
        apply_update("alpha\nbeta\ngamma\n", overlapping)


def test_parse_reports_format_error_location_and_target() -> None:
    with pytest.raises(PatchError) as raised:
        parse_patch(
            "*** Begin Patch\n*** Update File: src/events.ts\n!old\n+new\n*** End Patch"
        )

    error = raised.value
    assert error.code == "patch_format_error"
    assert error.line_number == 3
    assert error.target_path == "src/events.ts"
    assert "hunk" in error.message.lower()
    assert error.__suppress_context__ is True
    assert "Traceback" not in error.message


def test_parse_rejects_malformed_lines_and_missing_boundaries() -> None:
    malformed = "*** Begin Patch\n*** Add File: new.txt\nnot an add line\n*** End Patch"
    with pytest.raises(PatchError) as malformed_error:
        parse_patch(malformed)
    assert malformed_error.value.code == "patch_format_error"
    assert malformed_error.value.line_number == 3
    assert "add" in malformed_error.value.message.lower()

    with pytest.raises(PatchError) as boundary_error:
        parse_patch("*** Add File: new.txt\n+content\n*** End Patch")
    assert boundary_error.value.code == "patch_format_error"
    assert boundary_error.value.line_number == 1
    assert "begin patch" in boundary_error.value.message.lower()


def test_update_preserves_original_line_ending_style() -> None:
    action = parse_patch(
        "*** Begin Patch\n*** Update File: notes.txt\n@@\n-old\n+new\n*** End Patch"
    )[0]
    assert apply_update("first\r\nold\r\nlast\r\n", action) == (
        "first\r\nnew\r\nlast\r\n"
    )


def test_update_preserves_missing_final_newline() -> None:
    action = parse_patch(
        "*** Begin Patch\n*** Update File: notes.txt\n@@\n-old\n+new\n*** End Patch"
    )[0]
    assert apply_update("old", action) == "new"


def test_parse_normalizes_fences_and_blank_lines() -> None:
    fenced = (
        "```diff\n"
        "*** Patch\n"
        "*** Add File: doc.md\n"
        "+# Title\n"
        "\n"
        "+Body\n"
        "*** Update File: app.py\n"
        "@@ def target():\n"
        " a = 1\n"
        "\n"
        "-b = 2\n"
        "+b = 3\n"
        "@@\n"
        "-c = 4\n"
        "+c = 5\n"
        "*** End Patch\n"
        "```\n"
    )
    actions = parse_patch(fenced)
    assert [type(action) for action in actions] == [AddFile, UpdateFile]
    assert actions[0].content == "# Title\n\nBody\n"
    update = actions[1]
    assert isinstance(update, UpdateFile)
    assert update.chunks[0].context == "def target():"
    assert update.chunks[0].old_lines == ("a = 1", "", "b = 2")
    assert update.chunks[0].new_lines == ("a = 1", "", "b = 3")
    assert update.chunks[1].context is None
    assert (
        apply_update("def target():\na = 1\n\nb = 2\nc = 4\n", update)
        == "def target():\na = 1\n\nb = 3\nc = 5\n"
    )


def test_range_like_hunk_header_requires_matching_literal_context() -> None:
    action = parse_patch(
        "*** Begin Patch\n*** Update File: notes.txt\n@@ -3 +3 @@\n"
        "-match\n+changed\n*** End Patch"
    )[0]
    assert apply_update("match\n-3 +3 @@\nmatch\n", action) == "match\n-3 +3 @@\nchanged\n"

    with pytest.raises(PatchError) as raised:
        apply_update("match\nbetween\nmatch\n", action)
    assert raised.value.code == "patch_context_mismatch"


def test_nearby_snippet_locates_and_excerpts_long_paragraph_substrings() -> None:
    filler = [f"L{i} unrelated filler line." for i in range(1, 30)]
    target_line = (
        "**82.8% 是服务业主导，不等于服务业吸纳。** "
        + ("背景说明内容很长很长，" * 20)
        + "这说明北京服务业单位产出吸纳的就业相对更少，二产相对更劳动密集。"
    )
    source = "\n".join([*filler, target_line, "after target"]) + "\n"
    action = parse_patch(
        "*** Begin Patch\n"
        "*** Update File: report.md\n"
        "@@\n"
        "-这说明北京服务业单位产出吸纳的就业相对更少，二产相对更劳动密集。\n"
        "+改写后的句子。\n"
        "*** End Patch"
    )[0]
    with pytest.raises(PatchError) as raised:
        apply_update(source, action)

    hint = raised.value.hint or ""
    assert "L30:" in hint
    assert "二产相对更劳动密集" in hint
