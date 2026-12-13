from io import StringIO
import json
import sqlite3
import time
from uuid import uuid4

import pytest

from eidos_runtime.db.personal_migration import migrate_personal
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
    send(server, "A", intent="new")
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


def test_out_of_scope_and_auto_review_require_action(server):
    server.model.responses = [
        ModelResponse(text="初版"),
        route(action="follow_up", target="W1"),
        ModelResponse(text="改完"),
        route(action="follow_up", target="invader"),
    ]
    send(server, "调查", intent="new", approvalMode="auto_review")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "修改要求")
    snap = wait(server, lambda s: s.entries[-1].state == "choice")
    entry = snap.entries[-1]
    assert len(server.model.contexts) == 2
    params = dict(
        operationId=str(uuid4()), messageId=entry.id, expectedRevision=entry.revision, choiceId=entry.choices[0].id
    )
    rpc(server, "personal/resolve", **params)
    rpc(server, "personal/resolve", **params)
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "不确定")
    snap = wait(server, lambda s: s.entries[-1].state == "failed")
    assert len(snap.works) == 1
    assert server.store.connection.execute("SELECT count(*) FROM runs").fetchone()[0] == 2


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
    send(server, "test", intent="new", approvalMode="auto_review")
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
    send(server, "test", intent="new")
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
    send(server, "看看这张图", intent="new", referenceIds=[ref.id])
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
    send(server, "需要审批的活动", intent="new")
    wait(server, lambda s: s.works and s.works[0].status == "waiting_approval")

    with pytest.raises(ApplicationError) as exc:
        server.personal.dispatch(PersonalReset(operationId=str(uuid4())))
    assert exc.value.code == "INVALID_STATE"
    still_waiting = server.personal.dispatch(PersonalRead())
    assert len(still_waiting.works) == 1 and still_waiting.works[0].status == "waiting_approval"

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
