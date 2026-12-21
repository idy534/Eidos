from datetime import datetime
from io import StringIO
import json
import sqlite3
import time
from uuid import uuid4

import pytest

from eidos_runtime.db.personal_migration import migrate_personal, migrate_personal_turns
from eidos_runtime.db.schema import V60_SCHEMA_SQL
from eidos_runtime.domain.personal import PersonalRead
from eidos_runtime.model.client import ScriptedModel, ModelResponse, ModelToolCall
from eidos_runtime.model.config import DEFAULT_MODEL_ID
from eidos_runtime.protocol.response_server import ResponseActionRuntimeServer
from eidos_runtime.sandbox.seatbelt import SeatbeltSelfTestResult


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("EIDOS_PROJECTLESS_ROOT", str(tmp_path / "home"))
    monkeypatch.setattr(
        "eidos_runtime.protocol.server.run_seatbelt_self_test",
        lambda *a, **k: SeatbeltSelfTestResult(True, ("test",), ()),
    )
    app = ResponseActionRuntimeServer(StringIO(), data_directory=tmp_path / "data", model=ScriptedModel([]))
    try:
        rpc(app, "initialize", client={"name": "test", "version": "1"}, protocolVersion=1)
        yield app
    finally:
        app.close()


def rpc(app, method, **params):
    key = "client-" + str(uuid4())
    app.dispatch({"jsonrpc": "2.0", "id": key, "method": method, "params": params})
    for _ in range(500):
        for line in app.output.getvalue().splitlines():
            obj = json.loads(line)
            if obj.get("id") == key:
                assert "result" in obj, obj
                return obj["result"]
        time.sleep(0.01)
    pytest.fail(method)


def wait(app, check):
    for _ in range(500):
        snap = app.personal.dispatch(PersonalRead())
        if check(snap):
            return snap
        time.sleep(0.01)
    pytest.fail(str(snap))


def send(app, text, **kw):
    return rpc(app, "personal/send", operationId=str(uuid4()), modelId=DEFAULT_MODEL_ID, text=text, **kw)


def route(**kw):
    return ModelResponse(tool_calls=(ModelToolCall("decision", "submit_route", kw),))


def test_migrate_and_rollback():
    with sqlite3.connect(":memory:") as db:
        db.executescript(V60_SCHEMA_SQL + "\nPRAGMA user_version=60;")
        db.execute("CREATE TABLE personal_entries(id)")
        with pytest.raises(sqlite3.Error):
            migrate_personal(db)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 60
        assert not db.execute("PRAGMA table_info(personal_work)").fetchall()
        db.execute("DROP TABLE personal_entries")
        migrate_personal(db)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 61
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_turn_upgrade_rollback_and_retry():
    with sqlite3.connect(":memory:") as db:
        db.executescript(V60_SCHEMA_SQL)
        migrate_personal(db)
        db.execute("CREATE TABLE personal_turn_links(id)")
        with pytest.raises(sqlite3.IntegrityError):
            migrate_personal_turns(db)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 61
        assert not db.execute("PRAGMA table_info(personal_questions)").fetchall()
        assert not db.execute("PRAGMA table_info(personal_run_details)").fetchall()
        db.execute("DROP TABLE personal_turn_links")
        migrate_personal_turns(db)
        migrate_personal_turns(db)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 62
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_two_turns_and_receipt(server):
    server.model.responses = [ModelResponse(text="first"), ModelResponse(text="second")]
    params = dict(operationId=str(uuid4()), modelId=DEFAULT_MODEL_ID, text="test request", intent="new")
    first = rpc(server, "personal/send", **params)
    assert rpc(server, "personal/send", **params) == first
    snap = wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    assert snap.entries[-1].text == "first"
    (w,) = snap.works
    rpc(
        server,
        "personal/setCompleted",
        operationId=str(uuid4()),
        workId=w.id,
        expectedRevision=w.revision,
        completed=True,
    )
    assert rpc(server, "personal/read")["works"][0]["completed"]
    send(server, "more", targetWorkId=w.id, intent="follow")
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert snap.entries[-1].text == "second"
    assert len(snap.works) == 1 and not snap.works[0].completed
    assert snap.works[0].session_id == w.session_id
    assert rpc(server, "personal/read", limit=1)["before"] == snap.entries[-1].seq


def test_natural_routing_and_interruption(server):
    server.model.responses = [
        route(action="new_work", title="研究"),
        ModelResponse(text="报告"),
        route(action="answer", text="简答"),
        route(action="follow_up", target="W1"),
        ModelResponse(text="更新报告"),
    ]
    send(server, "研究问题")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "中间问个事")
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert snap.entries[-1].text == "简答"
    send(server, "补一列")
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert snap.entries[-1].text == "更新报告"
    assert len(snap.works) == 1


def test_approval_parks_only_one_work_and_delivers_after_resolution(server):
    server.model.responses = [
        ModelResponse(
            tool_calls=(ModelToolCall("ask", "request_permissions", {"permissions": {"network": {"enabled": True}}}),)
        ),
        ModelResponse(text="B result"),
        ModelResponse(text="A result"),
    ]
    send(server, "A", intent="new", approvalMode="manual")
    snap = wait(server, lambda s: s.works and s.works[0].status == "waiting_approval")
    w = snap.works[0]
    send(server, "Add the comparison", intent="follow", targetWorkId=w.id)
    wait(server, lambda s: s.entries[-1].state == "held")
    assert server.store.approval_user_evidence(w.run_id) == ("A",)
    send(server, "B", intent="new")
    wait(server, lambda s: any(e.text == "B result" for e in s.entries))
    assert server.store.approval_user_evidence(w.run_id) == ("A",)
    (req,) = server.supervisor.pending_approvals
    server.dispatch({"jsonrpc": "2.0", "id": req, "result": {"decision": "reject"}})
    snap = wait(server, lambda s: any(e.text == "A result" for e in s.entries))
    assert snap.entries[1].delivery == "injected"
    assert server.store.approval_user_evidence(w.run_id) == ("A", "Add the comparison")


def test_confirmed_stop_from_chat_cancels_that_run(server):
    server.model.responses = [
        ModelResponse(
            tool_calls=(ModelToolCall("ask", "request_permissions", {"permissions": {"network": {"enabled": True}}}),)
        ),
        route(action="stop", target="W1"),
        route(action="stop", target="W1"),
    ]
    send(server, "查新闻", intent="new", approvalMode="manual")
    w = wait(server, lambda s: s.works and s.works[0].status == "waiting_approval").works[0]
    send(server, "先停掉新闻那个")
    ask = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert ask.choices[0].id == "stop:" + w.id
    rpc(server, "personal/resolve", operationId=str(uuid4()), messageId=ask.id,
        choiceId=ask.choices[0].id, expectedRevision=ask.revision)
    snap = wait(server, lambda s: any(e.text == "已停止「查新闻」。" for e in s.entries))
    assert server.store.read_run(w.run_id)["status"] in {"canceled", "interrupted"}
    assert snap.works[0].status not in {"running", "waiting_approval"}

    # The run is already over when the user asks again: nothing to stop, no new run.
    send(server, "停掉它")
    snap = wait(server, lambda s: s.entries[-1].kind == "reply" and s.entries[-1].text != "已停止「查新闻」。")
    assert snap.entries[-1].text == "这项工作当前没有在执行。"
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 1


def test_stop_confirmed_after_the_run_finished_reports_it_and_keeps_the_result(server):
    server.model.responses = [
        ModelResponse(
            tool_calls=(ModelToolCall("ask", "request_permissions", {"permissions": {"network": {"enabled": True}}}),)
        ),
        route(action="stop", target="W1"),
        ModelResponse(text="新闻结果"),
    ]
    send(server, "查新闻", intent="new", approvalMode="manual")
    w = wait(server, lambda s: s.works and s.works[0].status == "waiting_approval").works[0]
    send(server, "先停掉新闻那个")
    ask = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    (req,) = server.supervisor.pending_approvals
    server.dispatch({"jsonrpc": "2.0", "id": req, "result": {"decision": "approve"}})
    wait(server, lambda s: any(e.text == "新闻结果" for e in s.entries))
    rpc(server, "personal/resolve", operationId=str(uuid4()), messageId=ask.id,
        choiceId=ask.choices[0].id, expectedRevision=ask.revision)
    snap = wait(server, lambda s: any(e.id == ask.id and e.state == "answered" for e in s.entries))
    assert snap.entries[-1].text == "「查新闻」已经结束了。"
    assert server.store.read_run(w.run_id)["status"] == "succeeded"


def test_auto_review_continues_without_extra_confirmation_and_blocks_invalid_target(server):
    server.model.responses = [
        ModelResponse(text="初版"),
        route(action="follow_up", target="W1"),
        ModelResponse(text="改完"),
        route(action="follow_up", target="invader"),
    ]
    send(server, "调查", intent="new", approvalMode="auto_review")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "修改要求")
    snap = wait(server, lambda s: len(s.entries) == 5)
    assert snap.entries[-1].text == "改完"
    assert snap.works[0].approval_mode == "auto_review"
    assert all(not entry.choices for entry in snap.entries)
    send(server, "不确定")
    # An unknown target asks which one; it never fails the message or reaches a work.
    snap = wait(server, lambda s: s.entries[-1].kind == "reply")
    assert snap.entries[-1].text == "你指的是哪一项？" and snap.entries[-1].work_id is None
    assert len(snap.works) == 1
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 2


def test_router_repairs_or_retries_a_broken_proposal_instead_of_failing(server):
    server.model.responses = [
        ModelResponse(text="不是提案"),  # Broken format: asked once more.
        route(action="answer", text="是闭源的。", relatesTo="H9"),  # Unknown reference is dropped.
        route(action="new_work", title="翻译和请假", parts=["把行程翻译成英文", "写一封请假邮件"]),
        route(action="answer", text=""),  # An empty answer is written out as a streamed one.
        ModelResponse(text="RAG 先检索再回答。"),
        ModelResponse(text="还是不是提案"),
        ModelResponse(text="依然不是"),
    ]
    send(server, "Obsidian 开源吗？")
    assert wait(server, lambda s: len(s.entries) == 2).entries[-1].text == "是闭源的。"
    send(server, "把行程翻译成英文，另外写一封请假邮件")
    ask = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert [c.label for c in ask.choices] == ["把行程翻译成英文", "写一封请假邮件"]
    send(server, "解释一下 RAG")
    wait(server, lambda s: s.entries[-1].text == "RAG 先检索再回答。")
    send(server, "随便说说")
    snap = wait(server, lambda s: s.entries[-1].state == "failed")
    assert snap.entries[-1].prompt == "未能处理这条消息，请重试。"
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 0


def test_new_work_aimed_at_an_existing_work_asks_first(server):
    server.model.responses = [ModelResponse(text="初稿"), route(action="new_work", title="改稿", target="W1")]
    send(server, "写周报", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "再弄一下")
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert snap.entries[-1].text == "你是想改已有的内容，还是另做一份新的？"
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 1


def test_cancel_wins_over_late_proposal(server):
    import threading

    started = threading.Event()
    resume = threading.Event()

    def complete(*args, **kwargs):
        started.set()
        resume.wait(3)
        return route(action="new_work", title="late")

    server.model.complete = complete
    try:
        receipt = send(server, "cancel")
        assert started.wait(3)
        e = server.personal.dispatch(PersonalRead()).entries[-1]
        rpc(server, "personal/cancel", operationId=str(uuid4()), messageId=receipt["messageId"], attemptId=e.attempt_id)
    finally:
        resume.set()
    snap = wait(server, lambda s: not server.personal._running)
    assert snap.entries[-1].state == "canceled"
    assert not snap.works


def test_stream_and_clarify(server):
    question = "你想找哪种好玩的事？比如：电影或剧集、游戏、线上活动、周末去哪玩，或者别的内容？"
    server.model.responses = [
        route(action="explain"),
        ModelResponse(text="中途的解释"),
        route(action="clarify", text=question),
        route(action="answer", text="来看看周末的活动。"),
    ]
    send(server, "解释一下")
    snap = wait(server, lambda s: len(s.entries) == 2)
    assert snap.entries[-1].text == "中途的解释"
    assert any(
        json.loads(line).get("method") == "personal/replyDelta" for line in server.output.getvalue().splitlines()
    )
    send(server, "我想看看有什么好玩的")
    snap = wait(server, lambda s: len(s.entries) == 4)
    user, reply = snap.entries[-2:]
    assert user.state == "answered" and not user.choices
    assert reply.kind == "reply" and reply.text == question and not reply.suggestions
    send(server, "周末去哪玩")
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert not snap.works
    recent = json.loads(server.model.contexts[-1][0]["content"])["recent"]
    assert [item["text"] for item in recent[-2:]] == [user.text, question]


def test_clarification_options_are_chat_suggestions_not_execution_choices(server):
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.domain.personal import PersonalResolve

    server.model.responses = [
        ModelResponse(text="done"),
        route(action="clarify", text="想怎么调整？", options=["调整风格", "继续生成", "调整风格"]),
        route(action="answer", text="收到"),
    ]
    send(server, "做一份设计", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "再看看")
    snap = wait(server, lambda s: len(s.entries) == 4)
    user, reply = snap.entries[-2:]
    assert not user.choices and user.state == "answered"
    assert reply.suggestions == ["调整风格", "继续生成"]
    assert rpc(server, "personal/read", limit=1)["entries"][0]["suggestions"] == reply.suggestions
    for choice in ("redirect", "new", reply.suggestions[0]):
        with pytest.raises(ApplicationError):
            server.personal.dispatch(
                PersonalResolve(operation_id=str(uuid4()), message_id=user.id, expected_revision=user.revision, choice_id=choice)
            )
    send(server, reply.suggestions[0], replyToEntryId=reply.id)
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert snap.entries[-1].text == "收到"
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 1


def test_legacy_route_choices_retire_without_dispatch(server):
    from eidos_runtime.domain.personal import PersonalSend

    def pending(text):
        return server.personal.repo.receive(
            PersonalSend(operation_id=str(uuid4()), model_id=DEFAULT_MODEL_ID, text=text)
        )["messageId"]

    old, redirected = pending("怎么玩？"), pending("旧消息")
    with server.store.database.transaction() as db:
        db.execute(
            "UPDATE personal_dispatches SET state='choice', prompt=?,options_json=? WHERE id=?",
            ("想玩什么？", json.dumps([{"id": "follow:abc"}, {"id": "new"}]), old),
        )
        db.execute(
            "UPDATE personal_dispatches SET options_json=? WHERE id=?",
            (json.dumps([{"id": "redirect", "workId": "abc"}]), redirected),
        )
    server.personal.recover()
    server.personal.recover()
    snap = server.personal.dispatch(PersonalRead())
    assert [e.state for e in snap.entries] == ["answered", "canceled", None]
    assert snap.entries[-1].text == "想玩什么？"
    assert not server.model.contexts and not snap.works


def test_restore_never_resumes_personal_dispatches(server, tmp_path):
    from eidos_runtime.db.backup import restore
    from eidos_runtime.domain.personal import PersonalSend

    server.model.responses = [route(action="answer", text="保留历史"), ModelResponse(text="仅原实例执行")]
    send(server, "历史消息")
    wait(server, lambda s: len(s.entries) == 2 and not server.personal._running)
    for state in ("pending", "preparing", "replying", "choice", "held"):
        receipt = server.personal.repo.receive(
            PersonalSend(operation_id=str(uuid4()), model_id=DEFAULT_MODEL_ID, text=state, intent="new",
                         approval_mode="full_access", full_access_confirmation="full-access-v1")
        )
        with server.store.database.transaction() as db:
            db.execute("UPDATE personal_dispatches SET state=? WHERE id=?", (state, receipt["messageId"]))
    archive = tmp_path / "data.zip"
    rpc(server, "data/backup", destination=str(archive))
    server.personal._wake()
    wait(server, lambda s: any(e.text == "仅原实例执行" for e in s.entries))

    restored = tmp_path / "restored"
    restore(archive, restored)
    app = ResponseActionRuntimeServer(StringIO(), data_directory=restored, model=ScriptedModel([]))
    try:
        rpc(app, "initialize", client={"name": "test", "version": "1"}, protocolVersion=1)
        snap = app.personal.dispatch(PersonalRead())
        assert snap.entries[1].text == "保留历史"
        assert [e.state for e in snap.entries[2:]] == ["canceled"] * 5
        assert not app.personal.repo.next() and not snap.works and not app.model.contexts
        app.model.responses = [route(action="answer", text="可以正常聊天")]
        send(app, "新消息")
        snap = wait(app, lambda s: s.entries[-1].text == "可以正常聊天")
        assert not snap.works and len(app.model.contexts) == 1
    finally:
        app.close()


def test_files_lookup_and_version_change(server, tmp_path):
    from eidos_runtime.persistence.worktrees import ProjectWorktreeRepository

    project = tmp_path / "project"
    project.mkdir()
    doc = project / "report.md"
    doc.write_text("feedback")
    binding = ProjectWorktreeRepository(server.store.database).get_or_create_project(project)
    server.model.responses = [
        ModelResponse(
            tool_calls=(
                ModelToolCall("report", "declare_outputs", {"outputs": [{"path": "report.md", "title": "交付件"}]}),
            )
        ),
        ModelResponse(text="查看结果"),
        ModelResponse(text="保留改动"),
    ]
    send(server, "汇总报告", intent="new", projectId=binding.id)
    snap = wait(server, lambda s: len(s.entries) == 2)
    result = snap.entries[-1]
    w = snap.works[0]
    assert w.project_id == binding.id and result.files and result.files[0].path == "report.md"
    doc.write_text("edited")
    send(server, "昨天的报告", intent="lookup", targetWorkId=w.id)
    found = wait(server, lambda s: len(s.entries) == 4).entries[-1]
    assert found.files == result.files and "变化" in found.text
    send(server, "保留修改", intent="follow", targetWorkId=w.id)
    confirm = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert "变化" in confirm.prompt
    doc.write_text("second edit")
    rpc(
        server,
        "personal/resolve",
        operationId=str(uuid4()),
        messageId=confirm.id,
        expectedRevision=confirm.revision,
        choiceId=confirm.choices[0].id,
    )
    again = wait(
        server, lambda s: s.entries[-1].state == "choice" and s.entries[-1].revision > confirm.revision
    ).entries[-1]
    rpc(
        server,
        "personal/resolve",
        operationId=str(uuid4()),
        messageId=again.id,
        expectedRevision=again.revision,
        choiceId=again.choices[0].id,
    )
    wait(server, lambda s: s.entries[-1].text == "保留改动")
    assert doc.read_text() == "second edit"


def test_projectless_isolation_and_explicit_excerpt(server):
    from eidos_runtime.persistence.history_search import HistorySearchRepository, HistoryScopeError
    from eidos_runtime.protocol.methods import SessionCreateRequestDto

    server.model.responses = [
        ModelResponse(text="可分享的结论。内部分析。"),
        ModelResponse(text="B"),
        ModelResponse(text="收到"),
    ]
    send(server, "source", intent="new")
    snap = wait(server, lambda s: len(s.entries) == 2)
    first = snap.works[0]
    send(server, "other", intent="new")
    second = wait(server, lambda s: len(s.entries) == 4).works[0]
    repo = HistorySearchRepository(server.store.database)
    with pytest.raises(HistoryScopeError):
        repo.project_scope(second.run_id)
    ordinary = server.personal.sessions.create(SessionCreateRequestDto(workspaceNameHint="普通"))
    run, _ = server.store.create_run(ordinary.id, "hello")
    assert not repo.search(run["id"], "内部分析", limit=3, scope="project").matches
    with pytest.raises(HistoryScopeError):
        repo.assert_readable(run["id"], first.session_id)
    server.store.fail_run(run["id"], "fixture")
    send(
        server,
        "引用",
        intent="follow",
        targetWorkId=second.id,
        sourceEntryId=snap.entries[1].id,
        excerpt="可分享的结论",
    )
    e = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert len(server.model.contexts) == 2
    rpc(
        server,
        "personal/resolve",
        operationId=str(uuid4()),
        messageId=e.id,
        expectedRevision=e.revision,
        choiceId=e.choices[0].id,
    )
    updated = wait(server, lambda s: s.entries[-1].text == "收到")
    context = json.dumps(server.model.contexts[-1], ensure_ascii=False)
    assert "可分享的结论" in context and "内部分析" not in context
    with pytest.raises(HistoryScopeError):
        repo.assert_referenced(updated.entries[-1].run_id, first.session_id)
    assert "可分享的结论" not in server.store.approval_user_evidence(updated.entries[-1].run_id)
    rpc(server, "session/delete", sessionId=first.session_id, operationId=str(uuid4()))
    after = server.personal.dispatch(PersonalRead())
    assert first.id not in {w.id for w in after.works}
    assert all("内部分析" not in item.text for item in after.entries)


def test_pending_visible_input_cannot_be_evidence(tmp_path):
    from eidos_runtime.db.storage import SessionStore
    from eidos_runtime.persistence.queued_runs import QueuedRunRepository
    from eidos_runtime.persistence.history_search import HistorySearchRepository, HistoryScopeError
    from eidos_runtime.domain.input_reference import InputReference

    root = tmp_path / "workspace"
    root.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    try:
        session = store.create_session(str(root))
        other = store.create_session(str(root))
        run, _ = store.create_run(session["id"], "initial")
        ref = InputReference(
            id="1" * 64, kind="history", label="draft", source=other["id"], sha256="2" * 64, status="location", size=1
        )
        source, _ = store.enqueue_run(session["id"], "late", references=[ref])
        QueuedRunRepository(store.database).change(
            session["id"], source["id"], "late", None, operation_id=str(uuid4()), target_run_id=run["id"]
        )
        history = HistorySearchRepository(store.database)
        assert store.approval_user_evidence(run["id"]) == ("initial",)
        with pytest.raises(HistoryScopeError):
            history.assert_referenced(run["id"], other["id"])
        store.consume_pending_input_facts(run["id"])
        assert store.approval_user_evidence(run["id"]) == ("initial", "late")
        history.assert_referenced(run["id"], other["id"])
    finally:
        store.close()


def test_pending_approval_fingerprint_survives_steer_and_reopen(tmp_path):
    from threading import Event
    from eidos_runtime.db.storage import SessionStore
    from eidos_runtime.persistence.queued_runs import QueuedRunRepository
    from eidos_runtime.runtime.approval import ApprovalDecision
    from eidos_runtime.runtime.engine import RuntimeEngine

    class SimulatedCrash(BaseException):
        pass

    store = SessionStore(tmp_path / "data")
    store.initialize()
    workspace = tmp_path / "local"
    workspace.mkdir()
    session = store.create_session(str(workspace))["id"]
    run = store.create_run(session, "original", approval_mode="manual")[0]["id"]

    def interrupt(_request, _cancel):
        source = store.enqueue_run(session, "补充")[0]
        QueuedRunRepository(store.database).change(
            session, source["id"], source["userInput"], None, operation_id=str(uuid4()), target_run_id=run
        )
        raise SimulatedCrash()

    try:
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "permission", "request_permissions", {"permissions": {"network": {"enabled": True}}}
                        ),
                    )
                )
            ]
        )
        with pytest.raises(SimulatedCrash):
            RuntimeEngine(store, model, lambda msg: None, request_approval=interrupt).run(run, Event())
        assert store.approval_user_evidence(run) == ("original",)
    finally:
        store.close()

    store = SessionStore(tmp_path / "data")
    store.initialize()
    replayed = []
    try:
        RuntimeEngine(
            store,
            ScriptedModel([ModelResponse(text="done")]),
            lambda msg: None,
            request_approval=lambda req, cancel: replayed.append(req) or ApprovalDecision("reject"),
        ).run(run, Event())
        assert len(replayed) == 1
        assert store.read_run(run)["status"] == "succeeded"
        assert store.approval_user_evidence(run) == ("original", "补充")
    finally:
        store.close()


def test_stale_confirmation_does_not_retarget(server):
    server.model.responses = [ModelResponse(text="ready"), route(action="follow_up", target="W1")]
    send(server, "test", intent="new", approvalMode="full_access", fullAccessConfirmation="full-access-v1")
    w = wait(server, lambda s: len(s.entries) == 2).works[0]
    send(server, "continue")
    msg = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    run, _ = server.store.create_run(w.session_id, "another", approval_mode="full_access")
    server.store.fail_run(run["id"], "fixture")
    rpc(
        server,
        "personal/resolve",
        operationId=str(uuid4()),
        messageId=msg.id,
        choiceId=msg.choices[0].id,
        expectedRevision=msg.revision,
    )
    wait(server, lambda s: any(e.id == msg.id and e.state == "failed" for e in s.entries))
    assert server.store.connection.execute("SELECT COUNT(*) FROM runs").fetchone()[0] == 2


def test_cancel_held_does_not_inject_after_approval(server):
    server.model.responses = [
        ModelResponse(
            tool_calls=(
                ModelToolCall("permission", "request_permissions", {"permissions": {"network": {"enabled": True}}}),
            )
        ),
        ModelResponse(text="ready"),
    ]
    send(server, "test", intent="new", approvalMode="manual")
    work = wait(server, lambda s: s.works and s.works[0].status == "waiting_approval").works[0]
    send(server, "withdraw", intent="follow", targetWorkId=work.id)
    held = wait(server, lambda s: s.entries[-1].state == "held").entries[-1]
    rpc(server, "personal/cancel", operationId=str(uuid4()), messageId=held.id, attemptId=held.attempt_id)
    (req,) = server.supervisor.pending_approvals
    server.dispatch({"jsonrpc": "2.0", "id": req, "result": {"decision": "reject"}})
    wait(server, lambda s: s.entries[-1].text == "ready")
    assert server.store.approval_user_evidence(work.run_id) == ("test",)


def test_stream_cancel_keeps_partial_and_does_not_stop_work(server):
    import threading

    primed, done = threading.Event(), threading.Event()

    def complete(context, cancel, on_text_delta, *, required_tool=None, **kwargs):
        if required_tool:
            return route(action="explain")
        on_text_delta("第一段")
        primed.set()
        cancel.wait(5)
        done.set()
        return ModelResponse(text="迟到结果")

    server.model.complete = complete
    send(server, "说明")
    assert primed.wait(3)
    entry = server.personal.dispatch(PersonalRead()).entries[0]
    assert entry.prompt == "第一段"
    rpc(server, "personal/cancel", messageId=entry.id, attemptId=entry.attempt_id, operationId=str(uuid4()))
    assert done.wait(3)
    snap = server.personal.dispatch(PersonalRead())
    assert snap.entries[0].state == "canceled"
    assert snap.entries[1].text == "第一段\n\n（已停止）"
    assert not snap.works


def test_confirm_exact_parts_never_sends_whole_request(server):
    server.model.responses = [
        route(action="clarify", parts=["问今天的进度", "整理新的报告"]),
        route(action="new_work", title="报告"),
        ModelResponse(text="新报告"),
    ]
    send(server, "问今天的进度，整理新的报告")
    entry = wait(server, lambda s: s.entries[0].state == "choice").entries[0]
    rpc(
        server,
        "personal/resolve",
        messageId=entry.id,
        expectedRevision=entry.revision,
        choiceId=entry.choices[1].id,
        operationId=str(uuid4()),
    )
    snap = wait(server, lambda s: s.entries[-1].text == "新报告")
    assert server.store.approval_user_evidence(snap.works[0].run_id) == ("整理新的报告",)
    assert snap.entries[0].choices[0].label == "问今天的进度"


def test_snapshot_includes_work_summary_approvals_and_attachment_items(server):
    from eidos_runtime.domain.input_reference import InputReference, InputSnapshot
    from eidos_runtime.persistence.input_context import InputContextRepository

    ref = InputReference(
        id="a" * 64,
        kind="image",
        label="preview.png",
        source="/tmp/preview.png",
        sha256="b" * 64,
        status="content",
        size=128,
    )
    InputContextRepository(server.store.database).save(InputSnapshot(reference=ref, mime="image/png"))
    server.model.responses = [
        ModelResponse(
            tool_calls=(ModelToolCall("ask", "request_permissions", {"permissions": {"network": {"enabled": True}}}),)
        ),
        ModelResponse(text="已经整理好了初稿并附带了关键要点。"),
    ]
    send(server, "看看这张图", intent="new", approvalMode="manual", referenceIds=[ref.id])
    pending = wait(server, lambda s: s.works and s.works[0].status == "waiting_approval")
    assert len(pending.approvals) == 1
    assert pending.approvals[0].status == "pending"
    assert pending.approvals[0].work_id == pending.works[0].id
    assert pending.entries[0].attachment_items
    assert pending.entries[0].attachment_items[0].kind == "image"
    assert pending.entries[0].attachment_items[0].path == "/tmp/preview.png"

    (req,) = server.supervisor.pending_approvals
    server.dispatch({"jsonrpc": "2.0", "id": req, "result": {"decision": "reject"}})
    done = wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    assert done.works[0].summary == "已经整理好了初稿并附带了关键要点。"
    assert len(done.approvals) == 1
    assert done.approvals[0].status == "rejected"
    assert done.approvals[0].decided_at is not None


def test_result_keeps_the_answer_written_before_a_closing_note(server):
    follow_up = ModelToolCall(
        "ask", "suggest_follow_up", dict(question="要导出吗？", options=["导出 Markdown"], title="对比", summary="对比表"),
    )
    server.model.responses = [
        ModelResponse(text="我先看看资料。", tool_calls=(ModelToolCall("read-1", "read_file", {"path": "notes.md"}),)),
        ModelResponse(text="| 软件 | 价格 |\n|---|---|\n| A | 免费 |", tool_calls=(follow_up,)),
        ModelResponse(text="对比表已经完成，内容见上文。"),
    ]
    send(server, "做个对比表", intent="new")
    snap = wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    text = snap.entries[-1].text
    # The table and its closing note both reach the chat; narration before the last tool does not.
    assert text.startswith("| 软件 | 价格 |") and text.endswith("对比表已经完成，内容见上文。")
    assert "我先看看资料" not in text
    assert server.personal.repo.source(snap.entries[-1].id)[1] == text


def test_recovered_create_confirmation_reuses_bound_work(server):
    server.model.responses = [ModelResponse(text="done")]
    start = server.personal.runs.start

    def crash(*args, **kwargs):
        raise RuntimeError("crash before run acceptance")

    server.personal.runs.start = crash
    receipt = send(server, "write report", intent="new")
    mid = receipt["messageId"]
    wait(server, lambda s: s.entries[-1].state == "failed" and s.works)
    # Recreate the state a crash between bind() and run acceptance leaves behind.
    with server.store.database.transaction() as db:
        db.execute(
            "UPDATE personal_dispatches SET state='preparing',options_json=? WHERE id=?",
            (json.dumps([{"id": "create", "label": "核对并继续", "projectId": None, "title": "write report"}]), mid),
        )
    server.personal.runs.start = start
    server.personal.recover()
    choice = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    rpc(
        server,
        "personal/resolve",
        operationId=str(uuid4()),
        messageId=mid,
        expectedRevision=choice.revision,
        choiceId="create",
    )
    snap = wait(server, lambda s: s.entries[-1].kind == "result")
    assert snap.entries[-1].text == "done"
    assert len(snap.works) == 1 and snap.works[0].id == mid
    assert server.store.connection.execute("SELECT count(*) FROM personal_work").fetchone()[0] == 1


def test_cancel_is_refused_while_workspace_is_preparing(server):
    import threading

    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.domain.personal import PersonalCancel

    entered, release = threading.Event(), threading.Event()
    sessions = server.personal.sessions

    class SlowSessions:
        def create(self, request):
            entered.set()
            release.wait(3)
            return sessions.create(request)

    server.model.responses = [ModelResponse(text="done")]
    server.personal.sessions = SlowSessions()
    try:
        mid = send(server, "make it", intent="new")["messageId"]
        assert entered.wait(3)
        entry = server.personal.dispatch(PersonalRead()).entries[-1]
        assert entry.state == "preparing"
        with pytest.raises(ApplicationError):
            server.personal.dispatch(
                PersonalCancel.model_validate(
                    {"operationId": str(uuid4()), "messageId": mid, "attemptId": entry.attempt_id}
                )
            )
    finally:
        release.set()
    snap = wait(server, lambda s: s.entries[-1].kind == "result")
    assert len(snap.works) == 1
    sessions_without_work = server.store.connection.execute(
        "SELECT count(*) FROM sessions s WHERE NOT EXISTS (SELECT 1 FROM personal_work w WHERE w.session_id=s.id)"
    ).fetchone()[0]
    assert sessions_without_work == 0


def test_moved_output_root_reads_as_missing(server, tmp_path):
    from eidos_runtime.domain.personal import PersonalFile

    server.model.responses = [ModelResponse(text="done")]
    send(server, "write", intent="new")
    work = wait(server, lambda s: s.entries[-1].kind == "result").works[0]
    gone = PersonalFile(
        path="report.md",
        execution_root=str(tmp_path / "removed-root"),
        version="v1",
        size_bytes=1,
        item_id="item",
        run_id=work.run_id,
    )
    assert server.personal._versions(work, [gone]) == {"item:report.md": "missing"}


def test_reset_clears_personal_data_preserves_ordinary_sessions_and_is_idempotent(server):
    from eidos_runtime.persistence.input_context import InputContextRepository
    from eidos_runtime.protocol.methods import SessionCreateRequestDto

    ordinary = server.personal.sessions.create(SessionCreateRequestDto(workspaceNameHint="普通保留会话"))
    server.model.responses = [
        ModelResponse(text="活动完成"),
        route(action="answer", text="重置后的新回复"),
    ]
    send(server, "建一个活动", intent="new")
    before = wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    personal_session_id = before.works[0].session_id
    InputContextRepository(server.store.database).write_draft("personal", "未发出的草稿", [])

    op_id = str(uuid4())
    res = rpc(server, "personal/reset", operationId=op_id)
    assert res == {"id": "reset"}
    after = server.personal.dispatch(PersonalRead())
    assert after.entries == []
    assert after.works == []
    assert after.approvals == []
    assert InputContextRepository(server.store.database).read_draft("personal").text == ""
    assert not server.store.connection.execute("SELECT 1 FROM sessions WHERE id=?", (personal_session_id,)).fetchone()
    assert server.store.connection.execute("SELECT 1 FROM sessions WHERE id=?", (ordinary.id,)).fetchone()
    assert not server.store.connection.execute("PRAGMA foreign_key_check").fetchall()

    # Replaying the exact same reset operationId must be idempotent and never wipe post-reset chat.
    send(server, "重新打个招呼")
    restarted = wait(server, lambda s: len(s.entries) == 2 and s.entries[-1].text == "重置后的新回复")
    assert rpc(server, "personal/reset", operationId=op_id) == {"id": "reset"}
    still_there = server.personal.dispatch(PersonalRead())
    assert [e.id for e in still_there.entries] == [e.id for e in restarted.entries]


def test_reset_refuses_while_work_waiting_approval_then_succeeds_after_completion(server):
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.domain.personal import PersonalReset

    server.model.responses = [
        ModelResponse(
            tool_calls=(ModelToolCall("ask", "request_permissions", {"permissions": {"network": {"enabled": True}}}),)
        ),
        ModelResponse(text="结束后结果"),
    ]
    send(server, "需要审批的活动", intent="new", approvalMode="manual")
    wait(server, lambda s: s.works and s.works[0].status == "waiting_approval")

    with pytest.raises(ApplicationError) as exc:
        server.personal.dispatch(PersonalReset(operationId=str(uuid4())))
    assert exc.value.code == "INVALID_STATE"
    still_waiting = server.personal.dispatch(PersonalRead())
    assert len(still_waiting.works) == 1 and still_waiting.works[0].status == "waiting_approval"

    wait(server, lambda _: bool(server.supervisor.pending_approvals))
    (req,) = server.supervisor.pending_approvals
    server.dispatch({"jsonrpc": "2.0", "id": req, "result": {"decision": "reject"}})
    wait(server, lambda s: any(e.kind == "result" for e in s.entries))

    rpc(server, "personal/reset", operationId=str(uuid4()))
    cleared = server.personal.dispatch(PersonalRead())
    assert cleared.entries == [] and cleared.works == [] and cleared.approvals == []


def test_reset_wins_over_late_router_proposal(server):
    import threading

    started = threading.Event()
    resume = threading.Event()

    def complete(*args, **kwargs):
        started.set()
        resume.wait(3)
        return route(action="new_work", title="late-work")

    server.model.complete = complete
    try:
        send(server, "正在路由的消息")
        assert started.wait(3)
        rpc(server, "personal/reset", operationId=str(uuid4()))
    finally:
        resume.set()
    snap = wait(server, lambda s: not server.personal._running)
    assert snap.entries == []
    assert snap.works == []
    assert server.store.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0


def suggestion(question, options, title, summary):
    return ModelResponse(tool_calls=(ModelToolCall(
        str(uuid4()), "suggest_follow_up",
        dict(question=question, options=options, title=title, summary=summary),
    ),))


def click_params(entry, index=0):
    q = entry.question
    assert q and not q.closed
    option = q.options[index]
    return dict(
        operationId=str(uuid4()), text=option.label, modelId=DEFAULT_MODEL_ID, visibleThroughSeq=entry.seq,
        replyToEntryId=entry.id, questionId=q.id, expectedQuestionRevision=q.revision, optionId=option.id,
    )


def test_travel_suggestions_and_historical_activity(server):
    server.model.responses = [
        route(action="new_work", title="推荐日本路线"),
        suggestion("想走哪条？", ["经典线", "冬日线", "慢旅行"], "推荐路线", "给出三条路线"),
        ModelResponse(text="经典线经过东京、京都、大阪。冬日线去北海道。慢旅行去九州。"),
        suggestion("按几天排？", ["就按 7 天排", "压缩到 5 天"], "规划经典线", "给出七天草案"),
        ModelResponse(text="我先按七天安排。"),
        ModelResponse(text="这是七天的行程。"),
        route(action="follow_up", target="W1", title="缩短到五天"),
        ModelResponse(text="这是五天的新行程。"),
    ]
    send(server, "想去日本玩，推荐一下")
    # Each round opens with a one-line reply before its result.
    first = wait(server, lambda s: len(s.entries) == 3)
    params = click_params(first.entries[-1])
    receipt = rpc(server, "personal/send", **params)
    assert rpc(server, "personal/send", **params) == receipt
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert snap.entries[2].question.selected_id == params["optionId"]
    assert snap.entries[2].question.closed and snap.entries[3].text == "经典线"
    assert "东京、京都、大阪" in json.dumps(server.model.contexts[-1], ensure_ascii=False)
    send(server, "第一条，别太赶")
    snap = wait(server, lambda s: len(s.entries) == 9)
    assert snap.entries[5].question.selected_id == snap.entries[5].question.options[0].id
    assert "就按 7 天排" in json.dumps(server.model.contexts[-1], ensure_ascii=False)
    assert server.store.approval_user_evidence(snap.works[0].run_id)[-1] == "第一条，别太赶"
    send(server, "改成五天")
    snap = wait(server, lambda s: len(s.entries) == 12)
    (work,) = snap.works
    page = rpc(server, "personal/listActivities", limit=2)
    rest = rpc(server, "personal/listActivities", before=page["before"])
    activities = page["items"] + rest["items"]
    assert len(activities) == len({a["id"] for a in activities}) == 4
    assert {a["sessionId"] for a in activities} == {work.session_id}
    assert activities[-1]["title"] == "推荐路线" and activities[-1]["summary"] == "给出三条路线"
    detail = rpc(server, "personal/readActivity", activityId=activities[-1]["id"])
    assert detail["steps"][0]["text"] == "想去日本玩，推荐一下"
    assert detail["steps"][-2]["text"] == first.entries[-1].text
    assert detail["steps"][-1]["kind"] == "follow_up"
    assert "冬日线" in detail["steps"][-1]["text"]
    assert "五天的新行程" not in str(detail)


def test_explanation_handoff_and_option_ownership(server):
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.domain.personal import PersonalSend

    server.model.responses = [
        route(action="answer", text="工作各自隔离，只传必要简报。", question="还想了解什么？",
              options=["帮我画一张这种架构图", "讲讲上下文压缩", "画时序图"]),
        route(action="new_work", title="架构图"),
        ModelResponse(text="绘图示例"),
    ]
    send(server, "怎么在一个聊天框处理多个任务？")
    reply = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    params = click_params(reply)
    for patch in (dict(visibleThroughSeq=reply.seq-1), dict(text="替换"), dict(modelId="other"),
                  dict(projectId="other"), dict(expectedQuestionRevision=4), dict(optionId="invented")):
        with pytest.raises(ApplicationError):
            server.personal.dispatch(PersonalSend.model_validate({**params, **patch}))
    rpc(server, "personal/send", **params)
    wait(server, lambda s: len(s.entries) == 4)
    with pytest.raises(ApplicationError):
        server.personal.dispatch(PersonalSend.model_validate({**params, "operationId": str(uuid4())}))
    actual = json.dumps(server.model.contexts[-1], ensure_ascii=False)
    assert "工作各自隔离" in actual and "一个聊天框处理多个任务" in actual
    assert "帮我画一张这种架构图" in actual


@pytest.mark.parametrize("typed", [False, True])
def test_ambiguous_script_asks_before_acting(server, typed):
    server.model.responses = [
        ModelResponse(text="初稿一"), ModelResponse(text="初稿二"),
        route(action="follow_up", target="W1"), ModelResponse(text="改完了。"),
    ]
    send(server, "幸存者偏差视频脚本", intent="new")
    first = wait(server, lambda s: len(s.entries) == 2)
    send(server, "容错率视频脚本", intent="new")
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "把那个脚本改一下")
    ask = wait(server, lambda s: len(s.entries) == 6).entries[-1]
    assert set(ask.suggestions) == {"幸存者偏差视频脚本", "容错率视频脚本"}
    assert len(rpc(server, "personal/listActivities")["items"]) == 2
    index = ask.suggestions.index("幸存者偏差视频脚本")
    if typed:
        send(server, "幸存者偏差")
    else:
        rpc(server, "personal/send", **click_params(ask, index))
    final = wait(server, lambda s: len(s.entries) == 8)
    assert final.entries[-1].work_id == first.works[0].id
    assert final.entries[-2].text == ("幸存者偏差" if typed else "幸存者偏差视频脚本")
    assert final.entries[-3].question.selected_id == ask.question.options[index].id
    assert "把那个脚本改一下" in json.dumps(server.model.contexts[-1], ensure_ascii=False)
    assert len(rpc(server, "personal/listActivities")["items"]) == 3


def test_follow_up_never_inherits_full_access(server):
    server.model.responses = [
        ModelResponse(text="已准备好"), route(action="follow_up", target="W1"), ModelResponse(text="已完成"),
    ]
    send(server, "准备", intent="new", approvalMode="full_access", fullAccessConfirmation="full-access-v1")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "继续")
    entry = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert "替我审批" in entry.prompt
    rpc(server, "personal/resolve", messageId=entry.id, expectedRevision=entry.revision,
        operationId=str(uuid4()), choiceId=entry.choices[0].id)
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert snap.works[0].approval_mode == "auto_review"


def test_grouping_only_adjacent_pending_inputs_in_one_scope(server):
    from eidos_runtime.domain.personal import PersonalSend

    server.model.responses = [
        route(action="new_work", title="日本五天行程", additionalMessages=2),
        ModelResponse(text="行程初稿"),
    ]
    messages = ["你看着办", "帮我做一份日本旅游攻略", "只玩五天"]
    for text in messages:
        server.personal.repo.receive(PersonalSend(
            text=text, modelId=DEFAULT_MODEL_ID, operationId=str(uuid4())
        ))
    server.personal._wake()
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert [e.text for e in snap.entries[:3]] == messages
    assert {e.run_id for e in snap.entries} == {snap.works[0].run_id}
    assert len(rpc(server, "personal/listActivities")["items"]) == 1
    assert server.store.approval_user_evidence(snap.works[0].run_id) == ("\n".join(messages),)


def test_work_pages_remain_bounded_and_restartable(server, tmp_path):
    workspace = tmp_path / "work"
    workspace.mkdir()
    sessions = [server.store.create_session(str(workspace))["id"] for _ in range(73)]
    with server.store.database.transaction() as db:
        for i, session in enumerate(sessions):
            db.execute("INSERT INTO personal_work(id,session_id,title) VALUES(?,?,?)", (str(uuid4()), session, str(i)))
    first = rpc(server, "personal/read", includeFiles=False)
    second = rpc(server, "personal/read", workBefore=first["workBefore"], view="work", includeFiles=False)
    assert len(first["works"]) == 64
    assert len({w["id"] for w in first["works"] + second["works"]}) == 73
    assert second["entries"] == [] and not second.get("workBefore")


def test_free_text_follows_an_explanation_without_taking_an_option(server):
    server.model.responses = [
        route(action="explain", question="想看哪一部分？", options=["隔离", "部署"]),
        ModelResponse(text="协调器负责交接，每个任务只拿自己的材料。"),
        route(action="new_work", title="架构图"),
        ModelResponse(text="这里是图。"),
    ]
    send(server, "多任务是怎么处理的？")
    reply = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    assert reply.suggestions == ["隔离", "部署"]
    send(server, "画一张这种架构图")
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert snap.entries[1].question.selected_id is None
    assert "协调器负责交接" in json.dumps(server.model.contexts[-1], ensure_ascii=False)


def test_ordinal_does_not_consume_a_question_arriving_after_send(server):
    server.model.responses = [route(action="answer", text="选哪条？", options=["东京", "大阪"])]
    send(server, "路线")
    reply = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    send(server, "第二个", visibleThroughSeq=reply.seq - 1)
    snap = wait(server, lambda s: len(s.entries) == 4)
    assert not snap.entries[1].question.closed
    assert "哪组" in snap.entries[-1].text
    assert len(server.model.contexts) == 1
    assert snap.works == []


@pytest.mark.parametrize("withdraw", [True, False])
def test_old_target_question_cannot_replay_an_edit_from_bare_text(server, withdraw):
    from eidos_runtime.application.errors import ApplicationError
    from eidos_runtime.domain.personal import PersonalSend

    server.model.responses = [
        ModelResponse(text="初稿一"), ModelResponse(text="初稿二"),
        route(action="follow_up", target="W1"),
        *([] if withdraw else [route(action="answer", text="天气晴")]),
        route(action="answer", text="南京是江苏省的省会。"),
    ]
    send(server, "南京旅行脚本", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "广州旅行脚本", intent="new")
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "把那个脚本改一下")
    ask = wait(server, lambda s: len(s.entries) == 6).entries[-1]
    stale = click_params(ask)
    send(server, "算了，取消修改" if withdraw else "今天天气怎么样？")
    snap = wait(server, lambda s: len(s.entries) == 8)
    assert snap.entries[5].question.closed is withdraw
    if withdraw:
        with pytest.raises(ApplicationError):
            server.personal.dispatch(PersonalSend.model_validate(stale))
    send(server, "南京")
    snap = wait(server, lambda s: len(s.entries) == 10 or s.entries[-1].state == "failed")
    assert snap.entries[5].question.selected_id is None
    assert snap.entries[-1].text == "南京是江苏省的省会。"
    assert len(rpc(server, "personal/listActivities")["items"]) == 2


def test_router_preserves_exact_reply_across_ordinary_answers(server):
    server.model.responses = [
        route(action="answer", text="第一条回复"), route(action="answer", text="第二条回复"),
        route(action="answer", text="收到"), route(action="explain"), ModelResponse(text="收到"),
    ]
    send(server, "问答一")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "问答二")
    snap = wait(server, lambda s: len(s.entries) == 4)
    for index, count in ((1, 6), (3, 8)):
        send(server, "详细说下这条", replyToEntryId=snap.entries[index].id, visibleThroughSeq=snap.entries[-1].seq)
        wait(server, lambda s: len(s.entries) == count)
        context = json.loads(server.model.contexts[-1][0]["content"])
        assert context["reply"] is None
        assert next(row["text"] for row in context["recent"] if row["key"] == context["replyEntry"]) == snap.entries[index].text


def test_result_from_opened_session_has_its_own_activity(server):
    server.model.responses = [
        ModelResponse(text="初稿"), ModelResponse(text="普通会话回复"),
        route(action="answer", text="你好"), route(action="answer", text="解释"),
    ]
    send(server, "初始任务", intent="new")
    work = wait(server, lambda s: len(s.entries) == 2).works[0]
    rpc(server, "run/start", sessionId=work.session_id, userInput="普通会话追加", modelId=DEFAULT_MODEL_ID)
    last = wait(server, lambda s: len(s.entries) == 3).entries[-1]
    activities = rpc(server, "personal/listActivities", workId=work.id)["items"]
    assert [a["id"] for a in activities] == [last.run_id, work.run_id]
    detail = rpc(server, "personal/readActivity", activityId=last.run_id)
    assert detail["activity"]["sessionId"] == work.session_id
    assert [s["text"] for s in detail["steps"]] == ["普通会话追加", "普通会话回复"]
    assert not server.personal.turns.is_personal(last.run_id)
    send(server, "你好")
    wait(server, lambda s: len(s.entries) == 5)
    assert "普通会话回复" not in server.model.contexts[-1][0]["content"]
    send(server, "解释一下", replyToEntryId=last.id)
    wait(server, lambda s: len(s.entries) == 7)
    context = json.loads(server.model.contexts[-1][0]["content"])
    cited = next(row for row in context["recent"] if row["key"] == context["replyEntry"])
    assert cited["text"] == "普通会话回复" and cited["work"] == context["reply"]


@pytest.mark.parametrize("action", ["delete", "edit", "steer"])
def test_queue_change_applies_to_every_grouped_message(server, monkeypatch, action):
    from eidos_runtime.domain.personal import PersonalSend
    from eidos_runtime.persistence.queued_runs import QueuedRunRepository

    monkeypatch.setattr(server.personal.runs._runtime, "prepare_next", lambda: None)
    server.model.responses = [route(action="new_work", title="旅程", additionalMessages=2)]
    texts = ["安排日本行程", "五天", "只去大阪"]
    for text in texts:
        server.personal.repo.receive(PersonalSend(text=text, modelId=DEFAULT_MODEL_ID, operationId=str(uuid4())))
    server.personal._wake()
    snap = wait(server, lambda s: s.entries[0].state == "sent")
    work = snap.works[0]
    target = None
    if action == "steer":
        running, _ = server.store.create_run(work.session_id, "正在执行")
        target = running["id"]
    repo = QueuedRunRepository(server.store.database)
    repo.change(work.session_id, work.run_id, "\n".join(texts), "只去东京" if action == "edit" else None,
                operation_id=str(uuid4()), target_run_id=target)
    entries = server.personal.dispatch(PersonalRead()).entries
    assert [e.kind for e in entries] == ["user", "user", "user", "reply"]
    entries = entries[:3]
    if action == "delete":
        assert all(e.state == "canceled" and e.run_id is None for e in entries)
    elif action == "edit":
        assert entries[0].text == "只去东京" and entries[0].run_id == work.run_id
        assert all(e.state == "canceled" and e.run_id is None for e in entries[1:])
        assert [row["text"] for row in server.personal.repo.recent(entries[-1].id, DEFAULT_MODEL_ID)] == ["只去东京"]
    else:
        assert all(e.state == "sent" and e.run_id == target and e.delivery == "pending" for e in entries)
        assert server.store.connection.execute("SELECT count(*) FROM input_mailbox WHERE run_id=?", (target,)).fetchone()[0] == 1


def test_bare_ordinal_never_chooses_between_open_questions(server):
    server.model.responses = [
        route(action="answer", text="去哪里？", options=["北京", "上海"]),
        route(action="answer", text="坐什么？", options=["火车", "飞机"]),
        route(action="answer", text="选了北京"),
    ]
    send(server, "给些目的地")
    first = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    send(server, "有哪些交通方式")
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "第一项")
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert "哪组" in snap.entries[-1].text
    assert not snap.entries[1].question.closed and not snap.entries[3].question.closed
    send(server, "第一项", replyToEntryId=first.id)
    snap = wait(server, lambda s: len(s.entries) == 8)
    assert snap.entries[1].question.selected_id == first.question.options[0].id
    assert not snap.entries[3].question.closed


def saved_names(app):
    from eidos_runtime.persistence.personalization import PersonalizationRepository
    prefs = PersonalizationRepository(app.store.database).read().preferences
    return prefs.assistant_name, prefs.preferred_name


def test_chat_rename_is_saved_with_the_reply_and_reaches_later_turns(server):
    server.model.responses = [
        route(action="answer", text="好的，以后我就叫阿福，也会叫你老谢。", assistantName="阿福", preferredName="老谢"),
        route(action="answer", text="我是阿福。"),
    ]
    send(server, "以后你就叫阿福吧，叫我老谢")
    wait(server, lambda s: len(s.entries) == 2)
    assert saved_names(server) == ("阿福", "老谢")
    notices = [json.loads(line) for line in server.output.getvalue().splitlines()]
    assert any(n.get("method") == "personalization/changed" for n in notices)
    assert rpc(server, "personalization/read")["preferences"]["assistantName"] == "阿福"

    send(server, "你叫什么")
    wait(server, lambda s: len(s.entries) == 4)
    context = json.loads(server.model.contexts[-1][0]["content"])
    assert context["assistantName"] == "阿福" and context["userName"] == "老谢"
    assert context["onboarding"] is True

    rpc(server, "personal/reset", operationId=str(uuid4()))
    # Reset names the assistant again; how the user is addressed is a global setting.
    assert saved_names(server) == ("", "老谢")


def test_rename_not_written_by_the_user_is_refused(server):
    server.model.responses = [
        route(action="answer", text="好，我改名叫小星了。", assistantName="小星"),
        route(action="new_work", title="写周报", assistantName="周报"),
        ModelResponse(text="周报草稿"),
    ]
    send(server, "你自己换个名字吧")
    snap = wait(server, lambda s: len(s.entries) == 2)
    assert snap.entries[-1].text.startswith("我还没改名字")
    assert saved_names(server) == ("", "")
    # A name is only saved with a direct reply, never alongside starting work.
    send(server, "帮我写周报")
    wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    assert saved_names(server) == ("", "")


def test_unsaved_name_claim_is_not_shown_and_a_picked_name_is_saved(server):
    server.model.responses = [
        route(action="answer", text="好，我叫「小简」。以后叫我小简就行。", options=["叫你「小简」", "叫你「阿办」"]),
        route(action="answer", text="好的，以后我就叫小简。"),
        route(action="answer", text="以后你可以叫我小星。"),
    ]
    send(server, "给自己起个名字")
    ask = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    # Nothing saved the name, so the reply cannot say it was chosen. The options stay.
    assert ask.text == "名字还没定。你可以从下面挑一个，或者直接告诉我想叫什么。"
    assert [o.label for o in ask.question.options] == ["叫你「小简」", "叫你「阿办」"]
    assert saved_names(server) == ("", "")
    # The user picks an option; the reply confirms it without setting the field. Runtime saves it.
    rpc(server, "personal/send", **click_params(ask))
    assert wait(server, lambda s: len(s.entries) == 4).entries[-1].text == "好的，以后我就叫小简。"
    assert saved_names(server) == ("小简", "")
    # A new name nobody asked for is refused.
    send(server, "今天天气不错")
    assert wait(server, lambda s: len(s.entries) == 6).entries[-1].text.startswith("我还没改名字")
    assert saved_names(server) == ("小简", "")


def test_remember_request_runs_as_work_instead_of_a_reply_that_claims_it(server):
    server.model.responses = [
        route(action="answer", text="我记住了：你对花生过敏。"),
        ModelResponse(text="已经记下：你对花生过敏。"),
        route(action="answer", text="记得，你对花生过敏。"),
    ]
    send(server, "记住：我对花生过敏")
    snap = wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    assert snap.entries[-1].text == "已经记下：你对花生过敏。" and len(snap.works) == 1
    assert all(e.text != "我记住了：你对花生过敏。" for e in snap.entries)
    # Asking whether something is remembered is an ordinary question.
    send(server, "你记住了吗？")
    snap = wait(server, lambda s: s.entries[-1].kind == "reply")
    assert snap.entries[-1].text == "记得，你对花生过敏。" and len(snap.works) == 1


def test_onboarding_ends_after_the_first_turns(server):
    server.model.responses = [route(action="answer", text=str(i)) for i in range(4)]
    for i in range(4):
        send(server, f"随便聊聊 {i}")
        wait(server, lambda s, i=i: len(s.entries) == 2 * (i + 1))
    context = json.loads(server.model.contexts[-1][0]["content"])
    assert context["onboarding"] is False and context["assistantName"] is None


def test_cancel_wins_over_late_rename(server):
    import threading

    started = threading.Event()
    resume = threading.Event()

    def complete(*args, **kwargs):
        started.set()
        resume.wait(3)
        return route(action="answer", text="好的，我叫阿福。", assistantName="阿福")

    server.model.complete = complete
    try:
        receipt = send(server, "叫你阿福")
        assert started.wait(3)
        e = server.personal.dispatch(PersonalRead()).entries[-1]
        rpc(server, "personal/cancel", operationId=str(uuid4()), messageId=receipt["messageId"], attemptId=e.attempt_id)
    finally:
        resume.set()
    snap = wait(server, lambda s: not server.personal._running)
    assert snap.entries[-1].state == "canceled"
    assert saved_names(server) == ("", "")


def test_work_run_knows_the_assistant_name(server):
    server.model.responses = [
        route(action="answer", text="好的，我叫阿福。", assistantName="阿福"),
        route(action="new_work", title="写周报"),
        ModelResponse(text="周报草稿"),
    ]
    send(server, "叫你阿福")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "帮我写周报")
    wait(server, lambda s: any(e.kind == "result" for e in s.entries))
    run_context = json.dumps(server.model.contexts[-1], ensure_ascii=False)
    assert 'Your name is \\"阿福\\"' in run_context and "The user is new to you" in run_context


def test_starting_work_says_one_line_before_the_result(server):
    server.model.responses = [
        route(action="new_work", title="查天气", text="我去查一下上海的天气，好了告诉你。"),
        ModelResponse(text="上海晴，12 度。"),
        # A reply that already claims the result is never shown.
        route(action="new_work", title="查新闻", text="已经帮你查好了：今天没有大新闻。"),
        ModelResponse(text="今天的三条新闻。"),
        ModelResponse(text="补充后的新闻。"),
    ]
    send(server, "上海今天天气怎么样")
    snap = wait(server, lambda s: len(s.entries) == 3)
    assert [e.kind for e in snap.entries] == ["user", "reply", "result"]
    assert snap.entries[1].text == "我去查一下上海的天气，好了告诉你。"
    assert snap.entries[1].work_id == snap.entries[2].work_id == snap.works[0].id
    send(server, "今天有什么新闻")
    snap = wait(server, lambda s: len(s.entries) == 6)
    assert snap.entries[4].text == "好，我这就去办，有结果了告诉你。"
    assert "已经帮你查好了" not in json.dumps([e.text for e in snap.entries], ensure_ascii=False)
    # Sending to a work picked in the list needs no reply.
    news = next(w for w in snap.works if w.title == "查新闻")
    send(server, "再加一条", targetWorkId=news.id, intent="follow")
    snap = wait(server, lambda s: len(s.entries) == 8)
    assert [e.kind for e in snap.entries[-2:]] == ["user", "result"]


def test_start_reply_never_reports_a_result_or_asks():
    from eidos_runtime.application.personal import _ack

    assert _ack("new_work", "我去查一下，好了告诉你。") == "我去查一下，好了告诉你。"
    for text in ("已经帮你查好了。", "我记住了。", "你想去几天？", "好" * 80, ""):
        assert _ack("new_work", text) == "好，我这就去办，有结果了告诉你。"
    assert _ack("follow_up") == "好，我接着处理，有结果了告诉你。" and _ack("answer", "好的") == ""

def _route_once(server, text, works, response, *, source=None, focus=None):
    from threading import Event

    from eidos_runtime.domain.personal import PersonalSend, PersonalWork

    app = server.personal
    app.repo.recent = lambda *_: [] if focus is None else [
        {"id": "h1", "work": focus, "kind": "user", "text": "上一条", "result_run_id": None}
    ]
    server.model.responses, server.model._index = [response], 0
    request = PersonalSend(operationId=str(uuid4()), modelId=DEFAULT_MODEL_ID, text=text)
    candidates = [
        PersonalWork(id=key, session_id=key, title=title, location="", revision=1, status="running", updated_at=0,
                     approval_mode="auto_review", completed=False, needs_check=False, worktree=False, files=[])
        for key, title in works.items()
    ]
    proposal, target, context = app._route("eval", "eval", request, candidates, source, Event(), Event())
    return proposal, target.id if target else None, context


def test_router_aims_at_the_work_the_message_names(server, monkeypatch):
    monkeypatch.setattr(server.personal.repo, "save_usage", lambda *_: None)
    works = {"A": "开源项目调研", "B": "演示文稿"}
    keys = lambda context: {c["title"]: c["key"] for c in context["candidates"]}  # noqa: E731
    # Order of candidates puts the named work first, so the focus is W2.
    _, _, context = _route_once(server, "调研结果出来了吗？", works, route(action="answer", text="x"), focus="B")
    assert context["named"] == keys(context)["开源项目调研"] == "W1"
    # A lookup or stop aimed at the focus goes to the named work instead.
    for action in ("lookup", "stop"):
        proposal, target, _ = _route_once(
            server, "调研结果出来了吗？", works, route(action=action, target="W2"), focus="B")
        assert (proposal.action, target) == (action, "A")
    # A change might only cite the named work. Ask which one instead of editing either.
    proposal, target, _ = _route_once(
        server, "按调研里的格式再加一页", works, route(action="follow_up", target="W2"), focus="B")
    assert proposal.action == "clarify" and target is None
    assert set(proposal.ambiguous_targets) == {"A", "B"}
    # Titles that share a word name neither work.
    proposal, target, context = _route_once(
        server, "把周报的数字对齐", {"A": "上周周报", "B": "本周周报"}, route(action="follow_up", target="W1"))
    assert context["named"] is None and (proposal.action, target) == ("follow_up", "A")


def test_unclear_stop_with_several_works_asks_which(server, monkeypatch):
    monkeypatch.setattr(server.personal.repo, "save_usage", lambda *_: None)
    works = {"A": "开源项目调研", "B": "演示文稿"}
    proposal, target, _ = _route_once(server, "停一下。", works, route(action="stop", target="W1"), focus="A")
    assert proposal.action == "clarify" and proposal.text == "你想停下哪一项？" and target is None
    # Stopping something other than the current work needs it named.
    proposal, target, _ = _route_once(server, "算了，三款就好", works, route(action="stop", target="W1"), focus="A")
    keyed = {c["key"]: c["title"] for c in _route_once(
        server, "算了，三款就好", works, route(action="answer", text="x"), focus="A")[2]["candidates"]}
    assert keyed["W1"] == "开源项目调研" and (proposal.action, target) == ("stop", "A")
    proposal, target, _ = _route_once(server, "算了，三款就好", works, route(action="stop", target="W2"), focus="A")
    assert proposal.action == "clarify" and target is None
    # The current work may be stopped in plain words.
    proposal, target, _ = _route_once(server, "先别查了", works, route(action="stop", target="W1"), focus="A")
    assert (proposal.action, target) == ("stop", "A")
    # With one active work, a bare stop is clear enough to confirm.
    proposal, target, _ = _route_once(server, "停一下", {"A": "开源项目调研"}, route(action="stop", target="W1"))
    assert (proposal.action, target) == ("stop", "A")


def test_reply_to_a_work_offers_only_that_work(server, monkeypatch):
    monkeypatch.setattr(server.personal.repo, "save_usage", lambda *_: None)
    _, _, context = _route_once(
        server, "这篇写完了吗？", {"A": "上周周报", "B": "本周周报"}, route(action="answer", text="x"), source="B")
    assert [c["title"] for c in context["candidates"]] == ["本周周报"] and context["reply"] == "W1"


def test_task_scheduled_from_a_work_reports_back_to_the_chat(server, tmp_path):
    from eidos_runtime.protocol.automations import AutomationDesktopRequest

    server.model.responses = [
        ModelResponse(text="已经安排好每天的简报。"),
        ModelResponse(text="今日简报：晴，12 度。"),
        ModelResponse(text="普通会话里的检查结果。"),
    ]
    send(server, "每天早上给我一份简报", intent="new")
    origin = wait(server, lambda s: any(e.kind == "result" for e in s.entries)).works[0]
    app = server._automation_application()
    plain = tmp_path / "plain"
    plain.mkdir()

    def run_now(session_id, name):
        task = app.execute(AutomationDesktopRequest.model_validate({
            "mode": "create", "kind": "cron", "name": name, "prompt": "整理今天的简报。",
            "schedule": {"expression": "0 8 * * *"}, "model": {"modelId": DEFAULT_MODEL_ID},
        }), context_session_id=session_id, operation_id=str(uuid4())).automation
        occurrence = app.run_now(task.id, str(uuid4())).occurrence_id
        for _ in range(500):
            record = app.repository.occurrence(occurrence)
            if record.run_id and server.store.read_run(record.run_id)["status"] == "succeeded":
                return record
            time.sleep(0.01)
        pytest.fail(str(record))

    record = run_now(origin.session_id, "早间简报")
    snap = wait(server, lambda s: s.entries[-1].text == "今日简报：晴，12 度。")
    scheduled = next(w for w in snap.works if w.session_id == record.session_id)
    today = datetime.now().astimezone()
    assert scheduled.id != origin.id and scheduled.title == f"早间简报 · {today.month}月{today.day}日"
    assert snap.entries[-1].kind == "result" and snap.entries[-1].work_id == scheduled.id
    # A task scheduled outside the assistant stays in its own conversation.
    other = run_now(server.store.create_session(str(plain))["id"], "普通检查")
    snap = server.personal.dispatch(PersonalRead())
    assert len(snap.works) == 2 and all(w.session_id != other.session_id for w in snap.works)
    assert snap.entries[-1].text == "今日简报：晴，12 度。"
