"""A Session attached to a message is a pointer the model reads on demand."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from eidos_runtime.application.input_context import InputContextApplication
from eidos_runtime.context.builder import ContextBuilder
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.memory.contracts import MemoryPolicyRequest
from eidos_runtime.persistence.input_context import InputContextRepository
from eidos_runtime.persistence.session_history import SessionHistoryRepository
from eidos_runtime.protocol.input_context import InputPrepareRequest
from eidos_runtime.protocol.session_fork import SessionForkRequest
from eidos_runtime.tools.contracts import result_model
from eidos_runtime.tools.read_session import ReadSessionResultData, read_session_entry
from eidos_runtime.tools.read_tool_output import read_tool_output_entry
from eidos_runtime.tools.search_history import SearchHistoryResultData, search_history_entry


@pytest.fixture
def projects(tmp_path: Path):
    from eidos_runtime.persistence.worktrees import ProjectWorktreeRepository

    store = SessionStore(tmp_path / "data")
    store.initialize()
    roots = []
    for name in ("alpha", "beta"):
        root = tmp_path / name
        root.mkdir()
        ProjectWorktreeRepository(store.database).get_or_create_project(root)
        roots.append(str(root))
    try:
        yield store, roots
    finally:
        store.close()


def _application(store: SessionStore) -> InputContextApplication:
    return InputContextApplication(store, SimpleNamespace(), lambda value: value)


def _reply(store, run_id, step, text):
    item = store.create_assistant_item(run_id, step)
    store.append_item_content(item["id"], text)
    store.complete_assistant_item_committed(item["id"])
    return item


def _tool(store, run_id, step, name, data, *, arguments="{}"):
    item = store.create_tool_item(run_id, step, 0, f"call-{uuid4()}", name, arguments)
    raw = json.dumps({"outcome": "success", "code": "ok", "summary": "done", "data": data}, ensure_ascii=False)
    store.complete_tool_item(item["id"], raw, model_result_json=raw)
    return item


def _packaging_session(store, root):
    """The earlier Session: a review, a fix request and the packaging commands."""
    session = store.create_session(root)
    store.rename_session(session["id"], "项目数量与项目名称查询")
    run, user = store.create_run(session["id"], "帮我修复 P1 及以上的问题。然后帮我再打包一次")
    shell = _tool(store, run["id"], 1, "run_shell", {"exitCode": 0, "stdout": "built dist/WallpaperGuard.exe"},
                  arguments=json.dumps({"command": r".\clean_env\Scripts\python.exe -m PyInstaller guard.spec"}))
    _tool(store, run["id"], 2, "memory_read", {"body": "private memory note"})
    reply = _reply(store, run["id"], 3, "P1 已修复，安装包已替换。")
    store.fail_run(run["id"], "fixture")
    return session, user, shell, reply


def _attach(store, current_id, source, item_ids=()):
    return _application(store).prepare(InputPrepareRequest(
        sessionId=current_id, kind="history", source=source, itemIds=list(item_ids),
    )).reference


def _call(entry, arguments, data_model=None):
    result = entry.adapter.execute(arguments, threading.Event())
    if data_model is not None and result["outcome"] == "success":
        result_model(data_model).model_validate_json(json.dumps(result))
    return result


def _read_session(store, run_id, **arguments):
    return _call(read_session_entry(store.database, run_id), arguments, ReadSessionResultData)


def _search(store, run_id, **arguments):
    return _call(search_history_entry(store.database, run_id), arguments, SearchHistoryResultData)


def _read_output(store, run_id, **arguments):
    return _call(read_tool_output_entry(store, run_id), arguments)


def test_whole_session_reference_is_a_pointer_and_the_model_reads_it_on_demand(projects):
    store, (alpha, beta) = projects
    earlier, _, shell, _ = _packaging_session(store, beta)
    current = store.create_session(alpha)
    # An explicit attachment is the user's choice: neither the other project
    # nor memory reading being off stops it.
    store.database.memory.policy(MemoryPolicyRequest(session_id=current["id"], scope="current", mode="off"))
    reference = _attach(store, current["id"], earlier["id"])
    snapshot = InputContextRepository(store.database).read(reference.id)
    assert reference.status == "location"
    assert f'read_session(sessionId="{earlier["id"]}")' in snapshot.text
    assert "P1" not in snapshot.text and "PyInstaller" not in snapshot.text

    run, _ = store.create_run(current["id"], f"同意，帮我修改吧。[@x](ref:{reference.id[:12]})", references=[reference])
    context = ContextBuilder(store).build(run["id"]).model_context
    section = next(item for item in context if item.get("sectionId") == f"input-reference:{reference.id}")
    assert "A pointer to another Eidos Session, not its contents." in section["content"]
    assert "Do not continue its tasks" in section["content"]
    assert "帮我修复 P1" not in json.dumps(context, ensure_ascii=False)

    page = _read_session(store, run["id"], sessionId=earlier["id"])
    assert page["outcome"] == "success"
    assert page["data"]["title"] == "项目数量与项目名称查询"
    assert page["data"]["workspace"] == beta
    [turn] = page["data"]["turns"]
    assert [(entry["type"], entry.get("toolName")) for entry in turn["entries"]] == [
        ("user", None), ("tool", "run_shell"), ("assistant", None),
    ]
    assert "PyInstaller" in turn["entries"][1]["text"]
    assert "nextCursor" not in page["data"]

    found = _search(store, run["id"], query="PyInstaller", sessionId=earlier["id"])["data"]["matches"]
    assert [(match["kind"], match["itemId"], match["sessionId"]) for match in found] == [
        ("tool", shell["id"], earlier["id"]),
    ]
    saved = _read_output(store, run["id"], callId=found[0]["readCallId"], itemId=found[0]["itemId"],
                         sessionId=earlier["id"], stream="result")
    assert "WallpaperGuard.exe" in saved["data"]["content"]
    assert _search(store, run["id"], query="private memory", sessionId=earlier["id"])["data"]["matches"] == []


def test_only_an_attached_session_is_readable_and_not_from_channel_runs(projects):
    store, (alpha, _) = projects
    attached, _, _, _ = _packaging_session(store, alpha)
    neighbour, _, neighbour_shell, _ = _packaging_session(store, alpha)
    current = store.create_session(alpha)
    reference = _attach(store, current["id"], attached["id"])
    run, _ = store.create_run(current["id"], "看看那次怎么打包的", references=[reference])

    assert _read_session(store, run["id"], sessionId=attached["id"])["outcome"] == "success"
    # A Session of the same project is found by the project scope, but its
    # tool calls are read only once the user attaches it.
    assert _read_session(store, run["id"], sessionId=neighbour["id"])["code"] == "history_scope_unavailable"
    assert _search(store, run["id"], query="PyInstaller", sessionId=neighbour["id"])["code"] == "history_scope_unavailable"
    refused = _read_output(store, run["id"], callId=neighbour_shell["toolCall"]["providerCallId"],
                           itemId=neighbour_shell["id"], sessionId=neighbour["id"], stream="arguments")
    assert refused["code"] == "history_scope_unavailable"
    mixed = _search(store, run["id"], query="PyInstaller", sessionId=attached["id"], scope="project")
    assert mixed["code"] == "invalid_arguments"

    store.connection.execute("INSERT INTO channel_run_origins(run_id,origin_json) VALUES(?, '{}')", (run["id"],))
    store.connection.commit()
    assert _read_session(store, run["id"], sessionId=attached["id"])["code"] == "history_scope_unavailable"
    assert _search(store, run["id"], query="PyInstaller", sessionId=attached["id"])["code"] == "history_scope_unavailable"


def test_deleted_attached_session_reports_that_it_is_gone(projects):
    store, (alpha, _) = projects
    attached, _, _, _ = _packaging_session(store, alpha)
    current = store.create_session(alpha)
    run, _ = store.create_run(current["id"], "继续", references=[_attach(store, current["id"], attached["id"])])
    store.delete_session(attached["id"])

    assert _read_session(store, run["id"], sessionId=attached["id"])["code"] == "session_not_found"
    assert _search(store, run["id"], query="打包", sessionId=attached["id"])["code"] == "session_not_found"


def test_selected_messages_are_inline_once_and_paged_in_later_turns(projects):
    store, (alpha, _) = projects
    attached, _, _, reply = _packaging_session(store, alpha)
    current = store.create_session(alpha)
    reference = _attach(store, current["id"], attached["id"], [reply["id"]])
    excerpt = InputContextRepository(store.database).read(reference.id).text
    assert reference.status == "content"
    assert excerpt.startswith(f"Messages the user selected from another Eidos Session ({attached['id']}).")
    assert f"[Assistant reply {reply['id']}]\nP1 已修复，安装包已替换。" in excerpt

    first, user = store.create_run(current["id"], "按这条结论继续", references=[reference])
    assert "P1 已修复" in json.dumps(ContextBuilder(store).build(first["id"]).model_context, ensure_ascii=False)
    store.fail_run(first["id"], "fixture")

    later, _ = store.create_run(current["id"], "同意，帮我修改吧")
    context = ContextBuilder(store).build(later["id"]).model_context
    section = next(item for item in context if item.get("sectionId") == f"input-reference:{reference.id}")
    assert "P1 已修复" not in section["content"]
    assert f"read_tool_output(callId='{user['id']}', stream='context', reference=1)" in section["content"]
    paged = _read_output(store, later["id"], callId=user["id"], stream="context", reference=1)
    assert paged["data"]["content"] == excerpt


def test_turns_page_from_newest_and_shorten_long_messages(projects):
    store, (alpha, _) = projects
    attached = store.create_session(alpha)
    runs = []
    for index in range(3):
        run, _ = store.create_run(attached["id"], f"请求 {index}")
        _reply(store, run["id"], 1, f"回复 {index} " + "长" * 2000 * (index == 2))
        store.fail_run(run["id"], "fixture")
        runs.append(run["id"])
    current = store.create_session(alpha)
    run, _ = store.create_run(current["id"], "看看", references=[_attach(store, current["id"], attached["id"])])

    newest = _read_session(store, run["id"], sessionId=attached["id"], limit=2)["data"]
    assert [turn["runId"] for turn in newest["turns"]] == runs[1:]
    assert newest["nextCursor"] == runs[1]
    reply = newest["turns"][1]["entries"][1]
    assert reply["truncated"] is True and len(reply["text"]) == 1500
    oldest = _read_session(store, run["id"], sessionId=attached["id"], limit=2, cursor=newest["nextCursor"])["data"]
    assert [turn["runId"] for turn in oldest["turns"]] == runs[:1]
    assert "nextCursor" not in oldest
    assert _read_session(store, run["id"], sessionId=attached["id"], cursor="unknown")["code"] == "invalid_arguments"


def test_fork_keeps_its_attached_sessions_readable_and_lists_inherited_turns(projects):
    store, (alpha, _) = projects
    attached, _, _, _ = _packaging_session(store, alpha)
    source = store.create_session(alpha)
    asked, _ = store.create_run(source["id"], "参考这次打包", references=[_attach(store, source["id"], attached["id"])])
    answer = _reply(store, asked["id"], 1, "好的")
    store.fail_run(asked["id"], "fixture")
    forked = SessionHistoryRepository(store.database).fork(SessionForkRequest.model_validate({
        "operationId": str(uuid4()), "sourceSessionId": source["id"], "sourceItemId": answer["id"],
        "target": {"kind": "same_workspace"},
    }), session_id=str(uuid4())).value
    run, _ = store.create_run(forked, "继续打包")

    assert _read_session(store, run["id"], sessionId=attached["id"])["outcome"] == "success"
    own = _read_session(store, run["id"], sessionId=forked, limit=5)["data"]["turns"]
    assert [[entry.get("text") for entry in turn["entries"]] for turn in own] == [
        ["参考这次打包", "好的"], ["继续打包"],
    ]
