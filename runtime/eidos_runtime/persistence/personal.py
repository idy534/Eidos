"""Transactional receipts for Personal. Execution state stays in runs and input_mailbox."""

from __future__ import annotations

import json
import re
from uuid import NAMESPACE_URL, uuid4, uuid5

from eidos_runtime.db.database import Repository, now_ms
from eidos_runtime.db.events import append_event
from eidos_runtime.db.repositories.sessions import _collect_declared_batch, _read_declared_outputs
from eidos_runtime.domain.personal import (
    PersonalError,
    PersonalApproval,
    PersonalAttachment,
    PersonalCancel,
    PersonalChoice,
    PersonalEntry,
    PersonalFile,
    PersonalRead,
    PersonalReset,
    PersonalResolve,
    PersonalSend,
    PersonalSetCompleted,
    PersonalSnapshot,
    PersonalWork,
)
from eidos_runtime.i18n import conversation_language, speaking, t
from eidos_runtime.persistence.personalization import read_settings, write_names
from eidos_runtime.persistence.queued_runs import insert_steering_input
from eidos_runtime.persistence.personal_turns import (
    PersonalTurnRepository, publish_question, publish_run_result, read_question, receive_link,
)
from eidos_runtime.runtime.state_machine import EventType

ACTIVE = {"running", "queued", "waiting_approval", "waiting_input", "waiting_agents", "finalizing"}
WAITING = {"waiting_approval", "waiting_input"}
FINISHED = {"succeeded", "failed", "canceled", "stopped", "interrupted"}
_BUSY = ("pending", "preparing", "replying")


def changed(db, key):
    append_event(db, EventType.PERSONAL_CHANGED, now_ms(), {"id": key})


# Tools that only present an answer. Text written before them is still part of the answer.
_PRESENTATION_TOOLS = ("suggest_follow_up", "declare_outputs")


def _result(db, run_id):
    """The run's answer: every assistant message after its last piece of work.

    A model may write the deliverable, then attach a follow-up question, then close
    with a short note that points back to it. The note alone would hide the deliverable.
    """
    answer = []
    for row in db.execute(
        "SELECT i.kind,i.status,t.tool_name,"
        "CASE WHEN i.kind='assistant_message' THEN substr(i.content,1,16000) END content "
        "FROM items i LEFT JOIN tool_calls t ON t.item_id=i.id WHERE i.run_id=? ORDER BY i.creation_seq",
        (run_id,),
    ):
        if row["kind"] == "assistant_message":
            if row["status"] == "completed" and row["content"]:
                answer.append(row["content"])
        elif row["kind"] != "tool_call" or row["tool_name"] not in _PRESENTATION_TOOLS:
            answer = []
    if answer:
        return "\n\n".join(answer)[:16000]
    row = db.execute(
        "SELECT substr(content,1,16000) FROM items WHERE run_id=? AND kind='assistant_message' "
        "AND status='completed' AND content<>'' ORDER BY creation_seq DESC LIMIT 1",
        (run_id,),
    ).fetchone()
    return row[0] if row else ""


def _files(db, run_id):
    batch = {}
    for row in db.execute(
        "SELECT i.id,tc.provenance_json,COALESCE(tc.ui_result_json,tc.result_json) AS result "
        "FROM items i JOIN tool_calls tc ON tc.item_id=i.id WHERE i.run_id=? AND i.status='completed' "
        "AND tc.tool_name='declare_outputs' AND tc.status='completed' ORDER BY i.creation_seq",
        (run_id,),
    ):
        _collect_declared_batch(
            batch, item_id=row["id"], run_id=run_id, provenance_raw=row["provenance_json"], result_raw=row["result"]
        )
    return [PersonalFile.model_validate(v) for v in list(batch.values())[-20:]]


def request_language(db, request_json, mid=None):
    """The language of the message a stored request holds, for what is written back to it."""
    try:
        text = json.loads(request_json or "{}").get("text") or ""
    except json.JSONDecodeError:
        text = ""
    earlier = (row[0] for row in db.execute(
        "SELECT text FROM personal_entries WHERE kind='user' AND seq<COALESCE("
        "(SELECT seq FROM personal_entries WHERE id=?),9223372036854775807) ORDER BY seq DESC LIMIT 5", (mid,)
    ).fetchall())
    return conversation_language(text, read_settings(db).preferences.response_language, earlier)


def task_language(db, task):
    """A notice about a scheduled task is written in the language it was asked in."""
    return conversation_language(task.prompt, read_settings(db).preferences.response_language)


def _summarize_text(raw: str | None, limit: int = 160) -> str | None:
    if not raw:
        return None
    compact = " ".join(raw.split())
    if not compact:
        return None
    return compact if len(compact) <= limit else compact[: limit - 1] + "…"


def _work_summary(db, session_id: str) -> str | None:
    row = db.execute(
        "SELECT substr(content,1,400) FROM items WHERE session_id=? AND kind='assistant_message' "
        "AND status='completed' AND content<>'' ORDER BY creation_seq DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    return _summarize_text(row[0] if row else None)


def _approval_fields(request_raw: str) -> tuple[str, str, str | None, str | None]:
    try:
        payload = json.loads(request_raw or "{}")
    except json.JSONDecodeError:
        payload = {}
    kind = str(payload.get("kind") or "tool")
    command = payload.get("command")
    if isinstance(command, list):
        command = " ".join(str(part) for part in command)
    elif not isinstance(command, str):
        command = None
    summary = payload.get("summary")
    summary_text = str(summary).strip() if isinstance(summary, str) and summary.strip() else None
    tool_name = payload.get("toolName") or payload.get("tool_name")
    path = payload.get("path")
    if kind == "command_execution":
        title = summary_text or t("执行终端命令")
        remote = payload.get("remoteTarget")
        if isinstance(remote, dict):
            detail = remote.get("name") or remote.get("host") or payload.get("cwd")
        else:
            detail = payload.get("cwd") or remote
    elif kind == "file_change":
        title = summary_text or (t("修改文件 {path}", path=path) if path else t("修改文件"))
        detail = path if isinstance(path, str) else None
    elif kind == "browser_access":
        title = summary_text or t("访问浏览器页面")
        detail = payload.get("url") if isinstance(payload.get("url"), str) else payload.get("toolName")
    elif kind == "network_access":
        title = summary_text or t("发起网络访问")
        hosts = payload.get("hosts")
        detail = payload.get("target") or payload.get("host") or payload.get("url") or (
            ", ".join(str(h) for h in hosts) if isinstance(hosts, list) and hosts else None
        )
    elif kind == "permission_request":
        title = summary_text or t("申请权限")
        detail = payload.get("reason") or payload.get("cwd")
    elif kind == "external_tool":
        title = summary_text or (t("调用工具 {name}", name=tool_name) if tool_name else t("调用外部工具"))
        detail = str(tool_name) if tool_name else None
    else:
        title = summary_text or t("请求执行授权")
        detail = str(tool_name) if tool_name else None
    return kind, _summarize_text(title, 120) or t("请求执行授权"), _summarize_text(str(detail) if detail else None, 180), command


def _approvals(db, work_id=None) -> list[PersonalApproval]:
    rows = db.execute(
        """SELECT a.id,w.id AS work_id,w.title AS work_title,w.session_id,a.run_id,a.status,
                  a.request_json,a.created_at,a.decided_at
           FROM approvals a
           JOIN runs r ON a.run_id=r.id
           LEFT JOIN agent_delegations d ON d.child_session_id=r.session_id
           LEFT JOIN runs p ON p.id=d.parent_run_id
           JOIN personal_work w ON w.session_id=coalesce(p.session_id,r.session_id)
           WHERE (? IS NULL OR w.id=?)
           ORDER BY CASE WHEN a.status='pending' THEN 0 ELSE 1 END, a.creation_seq DESC
           LIMIT 40""",
        (work_id, work_id),
    )
    items: list[PersonalApproval] = []
    size = 0
    for r in rows:
        kind, title, detail, command = _approval_fields(r["request_json"])
        item = PersonalApproval(
            id=r["id"],
            work_id=r["work_id"],
            work_title=r["work_title"],
            session_id=r["session_id"],
            run_id=r["run_id"],
            status=r["status"],
            kind=kind,
            title=title,
            detail=detail,
            command=command,
            created_at=r["created_at"],
            decided_at=r["decided_at"],
        )
        if len(item.model_dump_json().encode()) > 24_000:
            item = item.model_copy(update={"command": None})
        size += len(item.model_dump_json().encode())
        if size > 160_000:
            break
        items.append(item)
    return items


def _attachment_items(db, ref_ids: list[str]) -> list[PersonalAttachment]:
    items: list[PersonalAttachment] = []
    for ref_id in ref_ids:
        row = db.execute("SELECT reference_json FROM input_references WHERE id=?", (ref_id,)).fetchone()
        if not row:
            continue
        try:
            ref = json.loads(row[0] or "{}")
        except json.JSONDecodeError:
            continue
        label = str(ref.get("label") or "").strip()
        if not label:
            continue
        source = ref.get("source") if isinstance(ref.get("source"), str) else None
        path = ref.get("path") if isinstance(ref.get("path"), str) else source
        items.append(
            PersonalAttachment(
                id=str(ref.get("id") or ref_id),
                kind=str(ref.get("kind") or "file"),
                label=label,
                path=path,
                mime_type=ref.get("mimeType") if isinstance(ref.get("mimeType"), str) else None,
            )
        )
    return items


def _works(db, work_id=None, *, files=True, include_summary=True, page=None):
    rows = db.execute(
        """SELECT w.*,w.rowid AS cursor,COALESCE(t.worktree_root,s.workspace_root) AS workspace_root,s.worktree_id,COALESCE(s.project_id,t.project_id) project_id,
                  p.name AS project,s.updated_at,r.id run_id,r.status,r.approval_mode,r.model_id,
                  EXISTS(SELECT 1 FROM user_input_requests q WHERE q.run_id=r.id AND q.status='pending'
                         AND r.status IN ('running','waiting_input')) pending_input,
                  EXISTS(SELECT 1 FROM runs x WHERE x.session_id=s.id AND x.reconciliation_required=1) needs_check
           FROM personal_work w JOIN sessions s ON w.session_id=s.id
           LEFT JOIN worktrees t ON t.id=s.worktree_id
           LEFT JOIN projects p ON p.id=COALESCE(s.project_id,t.project_id)
           LEFT JOIN runs r ON r.id=(SELECT id FROM runs WHERE session_id=s.id ORDER BY
             CASE WHEN status IN ('running','waiting_approval','waiting_input','waiting_agents','finalizing') THEN 0
                  WHEN status='queued' THEN 1 ELSE 2 END,creation_seq DESC LIMIT 1)
           WHERE (? IS NULL OR w.id=?)""" +
        (" AND w.rowid<? ORDER BY w.rowid DESC LIMIT 65" if page is not None else
         " ORDER BY w.completed_at IS NOT NULL,s.updated_at DESC,w.rowid DESC"),
        (work_id, work_id, page["before"] or 2**63-1) if page is not None else (work_id, work_id),
    )
    works = []
    size = 0
    last_cursor = None
    for r in rows:
        item = PersonalWork(
            id=r["id"],
            session_id=r["session_id"],
            title=r["title"],
            project_id=r["project_id"],
            project=r["project"],
            location=r["workspace_root"],
            revision=r["revision"],
            status=r["status"] or "new",
            run_id=r["run_id"],
            updated_at=r["updated_at"],
            approval_mode=r["approval_mode"] or "manual",
            model_id=r["model_id"],
            completed=r["completed_at"] is not None,
            needs_check=bool(r["needs_check"]),
            worktree=bool(r["worktree_id"]),
            pending_input=bool(r["pending_input"]),
            summary=_work_summary(db, r["session_id"]) if include_summary else None,
            files=[PersonalFile.model_validate(f) for f in _read_declared_outputs(db, r["session_id"])]
            if files
            else [],
        )
        if page is not None:
            size += len(item.model_dump_json().encode())
            if works and (size > 320_000 or len(works) == 64):
                page["next"] = last_cursor
                break
            last_cursor = r["cursor"]
        works.append(item)
    return works


def _guard(db, message_id, attempt):
    row = db.execute("SELECT * FROM personal_dispatches WHERE id=? AND attempt=?", (message_id, attempt)).fetchone()
    if not row or row["state"] not in _BUSY:
        raise PersonalError(t("这条消息已经处理或取消"))
    return row


def _move(db, mid, state, prompt="", options=(), **fields):
    assignments = "".join(f",{key}=?" for key in fields)
    db.execute(
        "UPDATE personal_dispatches SET state=?,revision=revision+1,prompt=?,options_json=?"
        + assignments
        + " WHERE id=?",
        (state, prompt, json.dumps(options, ensure_ascii=False), *fields.values(), mid),
    )
    changed(db, mid)


def _record_result(db, run_id, stamp):
    eid = str(uuid4())
    inserted = db.execute(
        "INSERT OR IGNORE INTO personal_entries(id,kind,result_run_id,created_at) VALUES(?,'result',?,?)",
        (eid, run_id, stamp),
    )
    if inserted.rowcount:
        publish_run_result(db, run_id, eid)


def work_transition(db, session_id, run_id, status, stamp):
    row = db.execute("SELECT id FROM personal_work WHERE session_id=?", (session_id,)).fetchone()
    if row is None:
        owner = db.execute(
            "SELECT w.id FROM agent_delegations d JOIN runs p ON p.id=d.parent_run_id "
            "JOIN personal_work w ON w.session_id=p.session_id WHERE d.child_session_id=?", (session_id,),
        ).fetchone()
        if owner:
            changed(db, owner["id"])  # A helper's approval is shown with the work that started it.
        return
    work_id = row["id"]
    if status in FINISHED:
        _record_result(db, run_id, stamp)
    if status == "created":
        db.execute("UPDATE personal_questions SET superseded=1,revision=revision+1 "
                   "WHERE work_id=? AND answered_by IS NULL AND superseded=0", (work_id,))
        db.execute("UPDATE personal_work SET completed_at=NULL,revision=revision+1 WHERE id=?", (work_id,))
    if status in FINISHED or status == "running":
        for held in db.execute(
            "SELECT d.* FROM personal_dispatches d JOIN personal_entries e ON d.id=e.id "
            "WHERE d.run_id=? AND d.state='held' ORDER BY e.seq",
            (run_id,),
        ).fetchall():
            if status in FINISHED:
                with speaking(request_language(db, held["request_json"], held["id"])):
                    _move(
                        db,
                        held["id"],
                        "choice",
                        t("本轮已结束，补充未生效。"),
                        [
                            {"id": "continue", "label": t("继续一轮"), "workId": work_id, "runId": run_id},
                        ],
                    )
                continue
            # Never reopen a decision already made by the user. A waiting supplement
            # carries no permission until the original question has been resolved.
            details = json.loads(held["options_json"])[0]
            active = db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
            request = PersonalSend.model_validate_json(held["request_json"])
            if (
                active["cancel_requested_at"] is not None
                or details["revision"] != _works(db, work_id, files=False)[0].revision
                or request.reference_ids
                or request.excerpt
                or not details["independent"]
            ):
                with speaking(request_language(db, held["request_json"], held["id"])):
                    _move(
                        db,
                        held["id"],
                        "choice",
                        t("原请求已处理。现在发送补充吗？"),
                        [
                            {"id": "continue", "label": t("发送补充"), "workId": work_id, "runId": run_id},
                        ],
                    )
                continue
            input_id, _ = insert_steering_input(db, session_id, run_id, request.text, "[]", stamp)
            _move(db, held["id"], "sent", input_id=input_id)
    changed(db, work_id)


def report_scheduled_session(db, origin_session_id, session_id, title):
    """A task scheduled from a personal work brings each execution back to the personal chat.

    Each execution keeps its own Session, so a busy work never skips one. As a personal work,
    its result enters the chat and its approvals reach the personal approval list.
    """
    if not origin_session_id or not db.execute(
        "SELECT 1 FROM personal_work WHERE session_id=?", (origin_session_id,)
    ).fetchone():
        return
    work_id = str(uuid5(NAMESPACE_URL, "personal-scheduled:" + session_id))
    if db.execute(
        "INSERT OR IGNORE INTO personal_work(id,session_id,title) VALUES(?,?,?)", (work_id, session_id, title[:80])
    ).rowcount:
        changed(db, work_id)


def notice_id(occurrence_id):
    return str(uuid5(NAMESPACE_URL, "personal-notice:" + occurrence_id))


def record_notice(db, occurrence_id, text):
    """A reminder reaches the chat as the assistant's own line. One per occurrence, even after a restart."""
    entry = notice_id(occurrence_id)
    if db.execute(
        "INSERT OR IGNORE INTO personal_entries(id,kind,text,created_at,source_id) VALUES(?,'reply',?,?,?)",
        (entry, text, now_ms(), occurrence_id),
    ).rowcount:
        changed(db, entry)


def report_schedule_problem(db, task, key, text):
    """A task arranged in the personal chat that fails or stops says so there. The user has no other place to notice."""
    if task.deleted_at is not None:
        return
    if task.delivery == "message" or task.created_from_session_id and db.execute(
        "SELECT 1 FROM personal_work WHERE session_id=?", (task.created_from_session_id,)
    ).fetchone():
        record_notice(db, key, t("「{name}」{text}", name=task.name, text=text))


def recent_notices(db, since):
    """Reminders shown since a time, newest first, so a reply such as 10 分钟后再提醒我 has a referent."""
    # The prefixes and lateness notes of a delivered reminder, in both languages it can be written in.
    return [re.sub(r"（原定 [^）]*）$| \(was due [^)]*\)$", "", row[0].removeprefix("提醒你：").removeprefix("Reminder: "))
            for row in db.execute(
        "SELECT e.text FROM personal_entries e JOIN scheduled_occurrences o ON o.id=e.source_id "
        "WHERE e.kind='reply' AND (e.text LIKE '提醒你：%' OR e.text LIKE 'Reminder: %') AND e.created_at>=? "
        "ORDER BY e.seq DESC LIMIT 3", (since,),
    )]


def change_queued(db, run_id, text, target, input_id):
    rows = db.execute(
        "SELECT d.id, a.message_id, d.request_json FROM personal_dispatches d "
        "JOIN personal_run_details a ON a.run_id=d.run_id "
        "WHERE d.run_id=? AND d.state='sent' AND d.input_id IS NULL", (run_id,),
    ).fetchall()
    for mid, root, request_json in rows:
        with speaking(request_language(db, request_json, mid)):
            if target:
                _move(db, mid, "sent", run_id=target, input_id=input_id)
            elif text is None:
                _move(db, mid, "canceled", t("排队消息已删除"))
            elif mid == root:
                db.execute("UPDATE personal_entries SET text=? WHERE id=?", (text, mid))
                changed(db, mid)
            else:
                # Editing the combined input replaces it as a whole. Preserve the
                # original bubbles without treating their text as live instructions.
                _move(db, mid, "canceled", t("排队消息已编辑，补充内容以编辑后的消息为准"), run_id=None)


def remove_personal_session(db, session_id):
    row = db.execute("SELECT id FROM personal_work WHERE session_id=?", (session_id,)).fetchone()
    if row:
        for item in db.execute("SELECT id,request_json FROM personal_dispatches WHERE work_id=?", (row[0],)).fetchall():
            with speaking(request_language(db, item[1], item[0])):
                _move(db, item[0], "canceled", t("工作已删除"), request_json="{}")
        changed(db, row[0])


def _save_reply(db, mid, text):
    eid = str(uuid4())
    db.execute(
        "INSERT INTO personal_entries(id,kind,text,created_at,source_id) VALUES(?,'reply',?,?,?)",
        (eid, text, now_ms(), mid),
    )
    return eid


def cancel_restored_dispatches(db):
    # A backup predates any work the original Runtime accepted after the copy.
    # Preserve the transcript, but never deliver an old instruction or confirmation.
    rows = db.execute(
        "SELECT id,request_json FROM personal_dispatches WHERE state IN ('pending','preparing','replying','held','choice')"
    ).fetchall()
    for mid, request_json in rows:
        with speaking(request_language(db, request_json, mid)):
            _move(db, mid, "canceled", t("此消息不会再次执行"))


class PersonalRepository(Repository):
    def receive(self, request: PersonalSend):
        def write(db):
            mid, stamp = str(uuid4()), now_ms()
            cursor = db.execute(
                "INSERT INTO personal_entries(id,kind,text,created_at,source_id) VALUES(?,'user',?,?,?)",
                (mid, request.text, stamp, request.reply_to_entry_id),
            )
            db.execute(
                "INSERT INTO personal_dispatches(id,attempt,request_json,state) VALUES(?,?,?,'pending')",
                (mid, str(uuid4()), request.model_dump_json(by_alias=True)),
            )
            if receive_link(db, mid, request):
                with speaking(request_language(db, request.model_dump_json(by_alias=True), mid)):
                    _save_reply(db, mid, t("已取消这次修改。"))
                _move(db, mid, "answered")
            else:
                changed(db, mid)
            return {"messageId": mid, "seq": cursor.lastrowid, "receivedAt": stamp}

        return self._write(
            write,
            operation_id=request.operation_id,
            operation_scope="personal/send",
            operation_request={k: v for k, v in request.to_wire_dict().items() if v is not None or
                               k not in {"questionId", "optionId", "expectedQuestionRevision", "visibleThroughSeq"}},
        )

    def next(self):
        with self.database.read_transaction() as db:
            row = db.execute(
                "SELECT d.* FROM personal_dispatches d JOIN personal_entries e ON d.id=e.id "
                "WHERE d.state='pending' ORDER BY e.seq LIMIT 1"
            ).fetchone()
            return dict(row) if row else None

    def works(self):
        with self.database.read_transaction() as db:
            return _works(db, files=False, include_summary=False)

    def files(self, work):
        with self.database.read_transaction() as db:
            return [PersonalFile.model_validate(f) for f in _read_declared_outputs(db, work.session_id)]

    def focus(self, mid):
        with self.database.read_transaction() as db:
            row = db.execute(
                "SELECT d.work_id FROM personal_dispatches d JOIN personal_entries e ON e.id=d.id "
                "WHERE e.seq<(SELECT seq FROM personal_entries WHERE id=?) AND d.state='sent' "
                "AND d.work_id IS NOT NULL ORDER BY e.seq DESC LIMIT 1",
                (mid,),
            ).fetchone()
            return row[0] if row else None

    def source(self, entry_id):
        with self.database.read_transaction() as db:
            row = db.execute(
                "SELECT e.*,COALESCE(d.work_id,w.id) work_id FROM personal_entries e "
                "LEFT JOIN personal_dispatches d ON d.id=CASE WHEN e.kind='reply' THEN e.source_id ELSE e.id END "
                "LEFT JOIN runs r ON r.id=e.result_run_id LEFT JOIN personal_work w ON w.session_id=r.session_id "
                "WHERE e.id=?",
                (entry_id,),
            ).fetchone()
            if not row:
                raise PersonalError(t("引用已失效"))
            return (
                row["work_id"],
                _result(db, row["result_run_id"]) if row["result_run_id"] else row["text"],
                _files(db, row["result_run_id"]) if row["result_run_id"] else [],
            )

    def read(self, request: PersonalRead) -> PersonalSnapshot:
        with self.database.read_transaction() as db:
            page = {"before": request.work_before}
            works = _works(db, request.work_id, files=request.include_files, include_summary=request.include_files, page=page)
            approvals = _approvals(db, request.work_id) if not request.work_before and not request.before else []
            entries = []
            before = None
            size = 0
            if request.view == "chat":
                rows = db.execute(
                    """SELECT e.*,d.state,d.attempt,d.revision,d.request_json,d.prompt,d.options_json,
                        COALESCE(d.work_id,w.id,source.work_id) work_id,COALESCE(d.run_id,e.result_run_id,source.run_id) run_id,
                        m.status delivery,r.status AS result_status,
                        json_extract(source.request_json,'$.projectId') source_project,source.state source_state,
                        CASE WHEN source.state='answered' THEN source.options_json END suggestions
                        FROM personal_entries e LEFT JOIN personal_dispatches d ON d.id=e.id
                        LEFT JOIN personal_dispatches source ON e.kind='reply' AND source.id=e.source_id
                        LEFT JOIN input_mailbox m ON m.id=d.input_id
                        LEFT JOIN runs r ON r.id=e.result_run_id LEFT JOIN personal_work w ON w.session_id=r.session_id
                        WHERE e.seq<? ORDER BY e.seq DESC LIMIT ?""",
                    (request.before or 2**63 - 1, request.limit + 1),
                )
                for r in rows:
                    if len(entries) == request.limit:
                        before = entries[-1].seq
                        break
                    result = r["result_run_id"]
                    original = json.loads(r["request_json"] or "{}")
                    options = json.loads(r["options_json"] or "[]") if r["state"] == "choice" else []
                    text = r["text"]
                    if result:
                        text = _result(db, result)
                        if r["result_status"] != "succeeded":
                            text = {"canceled": t("本轮已停止"), "interrupted": t("执行已中断")}.get(
                                r["result_status"], t("本轮未完成，请查看过程。")
                            )
                    ref_ids = original.get("referenceIds", [])
                    att_items = _attachment_items(db, ref_ids) if ref_ids else []
                    question = read_question(db, r["id"]) if r["kind"] != "user" else None
                    entry = PersonalEntry(
                        seq=r["seq"],
                        id=r["id"],
                        kind=r["kind"],
                        created_at=r["created_at"],
                        text=text,
                        source_id=r["source_id"],
                        project_id=r["source_project"] or original.get("projectId"),
                        work_id=r["work_id"],
                        run_id=r["run_id"],
                        state=r["state"],
                        delivery=r["delivery"],
                        revision=r["revision"],
                        attempt_id=r["attempt"],
                        prompt=r["prompt"] or None,
                        question=question,
                        suggestions=([opt.label for opt in question.options] if question else
                                     json.loads(r["suggestions"] or "[]")) or None,
                        choices=[
                            PersonalChoice.model_validate(
                                {k: opt[k] for k in ("id", "label", "workId", "runId") if k in opt}
                            )
                            for opt in options
                        ]
                        or None,
                        excerpt=original.get("excerpt"),
                        # A reply that starts a work names its run too, but only the result delivers files.
                        files=_files(db, r["run_id"]) if r["run_id"] and (
                            r["kind"] == "result" or r["source_state"] == "answered") else None,
                        attachments=[item.label for item in att_items] or None,
                        attachment_items=att_items or None,
                    )
                    size += len(entry.model_dump_json().encode())
                    if size > 440_000 and entries:
                        before = entries[-1].seq
                        break
                    entries.append(entry)
            return PersonalSnapshot(entries=entries[::-1], works=works, approvals=approvals, before=before,
                                    work_before=page.get("next"))

    def save_usage(self, mid, attempt, data):
        with self.database.transaction() as db:
            db.execute(
                "UPDATE personal_dispatches SET usage_json=json_insert(usage_json,'$[#]',json(?)) "
                "WHERE id=? AND attempt=?",
                (json.dumps(data), mid, attempt),
            )

    def update(self, mid, attempt, state, prompt="", options=(), *, partial=None, **fields):
        with self.database.transaction() as db:
            row = _guard(db, mid, attempt)
            if state == "failed" and row["state"] == "preparing":
                options = json.loads(row["options_json"])  # A retry replays the same workspace creation.
            if partial:
                _save_reply(db, mid, partial + "\n\n" + t("（回复中断）"))
            _move(db, mid, state, prompt, options, **fields)

    def answer(self, mid, attempt, text, work_id=None, run_id=None, *, question=None, suggestions=(), targets=(),
               names=None):
        with self.database.transaction() as db:
            self.answer_in(db, mid, attempt, text, work_id, run_id, question=question, suggestions=suggestions,
                           targets=targets, names=names)

    @staticmethod
    def answer_in(db, mid, attempt, text, work_id=None, run_id=None, *, question=None, suggestions=(), targets=(),
                  names=None):
        """Reply inside the caller's transaction, so a change and the reply reporting it commit together."""
        _guard(db, mid, attempt)
        eid = _save_reply(db, mid, text)
        if names:
            # A rename is kept only with the reply that confirms it; a canceled attempt saves neither.
            write_names(db, **names)
        if work_id and not db.execute("SELECT 1 FROM personal_work WHERE id=?", (work_id,)).fetchone():
            raise PersonalError(t("工作已被删除"))
        # Suggestions belong to the reply. They never authorize a dispatch via resolve().
        publish_question(db, eid, work_id, question, suggestions, targets)
        _move(db, mid, "answered", work_id=work_id, run_id=run_id)

    def carry(self, mid, attempt, question, fields):
        """Keep files from the message this one answers a question about."""
        with self.database.transaction() as db:
            row = _guard(db, mid, attempt)
            # A click may have claimed the question while the free-text reply was routing.
            claimed = db.execute(
                "UPDATE personal_questions SET revision=revision+(answered_by IS NULL),answered_by=? "
                "WHERE entry_id=? AND superseded=0 AND (answered_by IS NULL OR answered_by=?) "
                "AND work_revision IS (SELECT revision FROM personal_work WHERE id=personal_questions.work_id)",
                (mid, question, mid),
            )
            if not claimed.rowcount:
                raise PersonalError(t("原问题已更新，请查看最新回复。"))
            db.execute("UPDATE personal_turn_links SET source_entry_id=? WHERE message_id=?", (question, mid))
            request = json.loads(row["request_json"])
            for key in ("questionId", "optionId", "expectedQuestionRevision"):
                request.pop(key, None)  # An option carries nothing itself; the chosen link is stored apart.
            merged = PersonalSend.model_validate(request).model_copy(update=fields)
            db.execute("UPDATE personal_dispatches SET request_json=? WHERE id=?",
                       (merged.model_dump_json(by_alias=True), mid))
            changed(db, mid)

    def bind(self, mid, attempt, session_id, title):
        with self.database.transaction() as db:
            _guard(db, mid, attempt)
            # A confirmation after an interrupted preparation replays the same Session create.
            bound = db.execute("SELECT session_id FROM personal_work WHERE id=?", (mid,)).fetchone()
            if bound is None:
                db.execute("INSERT INTO personal_work(id,session_id,title) VALUES(?,?,?)", (mid, session_id, title))
            elif bound["session_id"] != session_id:
                raise PersonalError(t("工作状态已变化，请重新选择"))
            _move(db, mid, "preparing", work_id=mid)
            return _works(db, mid, files=False)[0]

    def _check(self, db, mid, attempt, work):
        _guard(db, mid, attempt)
        current = _works(db, work.id, files=False, include_summary=False)
        if not current or current[0] != work.model_copy(
            update={"files": [], "summary": None, "updated_at": current[0].updated_at}
        ):
            raise PersonalError(t("工作状态已变化，请重新选择"))
        if work.needs_check:
            raise PersonalError(t("请先核对上次操作的结果"))

    def accept(self, mid, attempt, work, extra, ack, create):
        with self.database.transaction() as db:
            self._check(db, mid, attempt, work)
            for message in extra:
                pending = _guard(db, message["id"], message["attempt"])
                if pending["state"] != "pending" or pending["revision"] != message["revision"]:
                    raise PersonalError(t("补充内容有变化，请核对后再发送。"))
            created, item = create(db)
            db.execute(
                "INSERT INTO personal_run_details(run_id,work_id,message_id,title) "
                "VALUES(?,?,?,coalesce((SELECT nullif(activity_title,'') FROM personal_turn_links WHERE message_id=?),?))",
                (created["id"], work.id, mid, mid, work.title if not work.run_id else (item.get("content") or "")[:60] or work.title),
            )
            _move(db, mid, "sent", work_id=work.id, run_id=created["id"])
            if ack:
                _save_reply(db, mid, ack)  # Said with the start, so it cannot follow the result.
            for message in extra:
                _move(db, message["id"], "sent", work_id=work.id, run_id=created["id"])
            return created, item

    def supplement(self, mid, attempt, work, text, references, independent):
        with self.database.transaction() as db:
            self._check(db, mid, attempt, work)
            if work.pending_input and work.status == "running":
                raise PersonalError(t("请先回答助理提出的必要问题，再发送补充。"))
            if work.status in WAITING:
                _move(
                    db,
                    mid,
                    "held",
                    t("待投递。若要阻止原操作，请先在原审批中拒绝。")
                    if work.status == "waiting_approval"
                    else t("待投递。请先回答工作中的问题。"),
                    [{"revision": work.revision, "independent": independent}],
                    work_id=work.id,
                    run_id=work.run_id,
                )
                return
            if work.status not in {"running", "waiting_agents"}:
                raise PersonalError(t("当前工作无法接收补充"))
            input_id, _ = insert_steering_input(
                db, work.session_id, work.run_id, text, json.dumps([r.to_wire_dict() for r in references]), now_ms()
            )
            _move(db, mid, "sent", work_id=work.id, run_id=work.run_id, input_id=input_id)

    def resolve(self, request: PersonalResolve | PersonalCancel | PersonalSetCompleted, partial=None):
        def write(db):
            if isinstance(request, PersonalSetCompleted):
                works = _works(db, request.work_id, files=False)
                if not works or works[0].revision != request.expected_revision:
                    raise PersonalError(t("工作已经变化"))
                work = works[0]
                if request.completed and (
                    work.status in ACTIVE
                    or work.needs_check
                    or db.execute(
                        "SELECT 1 FROM personal_dispatches WHERE work_id=? AND state IN ('choice','held','preparing','pending')",
                        (work.id,),
                    ).fetchone()
                ):
                    raise PersonalError(t("请先处理未完成的操作"))
                db.execute(
                    "UPDATE personal_work SET revision=revision+1,completed_at=? WHERE id=?",
                    (now_ms() if request.completed else None, work.id),
                )
                changed(db, work.id)
                return {"id": work.id}
            mid = request.message_id
            row = db.execute("SELECT * FROM personal_dispatches WHERE id=?", (mid,)).fetchone()
            if not row or row["state"] in {"sent", "answered", "canceled"}:
                raise PersonalError(t("这条消息已处理"))
            if isinstance(request, PersonalCancel):
                if row["attempt"] != request.attempt_id:
                    raise PersonalError(t("这条消息已经变化"))
                if row["state"] == "preparing":
                    # The Session may already exist. Canceling now would leave it unbound.
                    raise PersonalError(t("正在准备，请稍候"))
                with speaking(request_language(db, row["request_json"], mid)):
                    if partial and row["state"] == "replying":
                        _save_reply(db, mid, partial + "\n\n" + t("（已停止）"))
                    _move(db, mid, "canceled", t("已停止"))
                return {"id": mid}
            if row["revision"] != request.expected_revision or row["state"] not in {"failed", "choice"}:
                raise PersonalError(t("选择已过期"))
            decision = next(
                (item for item in json.loads(row["options_json"]) if item.get("id") == request.choice_id), None
            )
            if request.choice_id == "retry" and row["state"] == "failed":
                decision = next(iter(json.loads(row["options_json"])), {})
            if decision is None:
                raise PersonalError(t("目标不在选项内"))
            if request.project_id:
                if decision.get("id") != "project":
                    raise PersonalError(t("无法切换项目"))
                decision["projectId"] = request.project_id
            if decision.get("id") == "project" and not request.project_id:
                raise PersonalError(t("请选择项目"))
            if "part" in decision:
                child = str(uuid4())
                req = PersonalSend.model_validate_json(row["request_json"]).model_copy(
                    update={
                        "text": decision["part"],
                        "operation_id": child,
                        "target_work_id": None,
                        "intent": "auto",
                        "reply_to_entry_id": None,
                        "expected_revision": None,
                        "question_id": None,
                        "option_id": None,
                        "expected_question_revision": None,
                    }
                )
                db.execute(
                    "INSERT INTO personal_entries(id,kind,text,source_id,created_at) VALUES(?,'user',?,?,?)",
                    (child, req.text, mid, now_ms()),
                )
                db.execute(
                    "INSERT INTO personal_dispatches(id,attempt,request_json,state) VALUES(?,?,?,'pending')",
                    (child, str(uuid4()), req.model_dump_json(by_alias=True)),
                )
                db.execute(
                    "INSERT INTO personal_turn_links(message_id,visible_through) "
                    "SELECT ?,visible_through FROM personal_turn_links WHERE message_id=?", (child, mid)
                )
                rest = [v for v in json.loads(row["options_json"]) if v != decision]
                with speaking(request_language(db, row["request_json"], mid)):
                    _move(db, mid, "choice" if rest else "answered", t("选择下一项") if rest else t("已分项处理"), rest)
            else:
                _move(
                    db,
                    mid,
                    "pending",
                    options=[decision] if decision else [],
                    attempt=str(uuid4()),
                    work_id=decision.get("workId") or row["work_id"],
                )
            return {"id": mid}

        return self._write(
            write,
            operation_id=request.operation_id,
            operation_scope="personal/" + type(request).__name__,
            operation_request=request.to_wire_dict(),
        )

    def prepare_reset(self) -> list[str]:
        with self.database.transaction() as db:
            works = _works(db, files=False, include_summary=False)
            if any(w.status in ACTIVE for w in works):
                raise PersonalError(t("还有活动正在进行中，请先停止后再清理。"))
            if db.execute("SELECT 1 FROM personal_dispatches WHERE state='preparing' LIMIT 1").fetchone():
                raise PersonalError(t("有活动正在准备，请稍后再清理。"))
            for row in db.execute(
                "SELECT id FROM personal_dispatches WHERE state IN ('pending','replying')"
            ).fetchall():
                _move(db, row["id"], "canceled", t("已停止"))
            return [w.session_id for w in works]

    def finalize_reset(self, request: PersonalReset):
        def write(db):
            works = _works(db, files=False, include_summary=False)
            if any(w.status in ACTIVE for w in works):
                raise PersonalError(t("还有活动正在进行中，请先停止后再清理。"))
            if db.execute("SELECT 1 FROM personal_dispatches WHERE state='preparing' LIMIT 1").fetchone():
                raise PersonalError(t("有活动正在准备，请稍后再清理。"))
            db.execute("DELETE FROM personal_dispatches")
            db.execute("DELETE FROM personal_entries")
            db.execute("DELETE FROM personal_work")
            db.execute("DELETE FROM input_drafts WHERE key='personal'")
            # A fresh start names the assistant again. How the user is addressed is a global setting.
            write_names(db, assistant_name="")
            changed(db, "reset")
            return {"id": "reset"}

        return self._write(
            write,
            operation_id=request.operation_id,
            operation_scope="personal/PersonalReset",
            operation_request=request.to_wire_dict(),
        )

    def recover(self):
        with self.database.transaction() as db:
            # Older inboxes stored conversational questions as route pickers. Keep
            # the question in chat history without reopening the removed actions.
            for row in db.execute(
                "SELECT id,state,prompt,options_json,request_json FROM personal_dispatches WHERE state IN ('choice','pending')"
            ).fetchall():
                ids = [opt.get("id", "") for opt in json.loads(row["options_json"])]
                with speaking(request_language(db, row["request_json"], row["id"])):
                    if row["state"] == "pending" and "redirect" in ids:
                        _move(db, row["id"], "canceled", t("已停止"))
                    elif row["state"] == "choice" and "new" in ids and "project" not in ids:
                        _save_reply(db, row["id"], row["prompt"] or t("能再说说你想做什么吗？"))
                        _move(db, row["id"], "answered")
            for row in db.execute(
                "SELECT id,options_json,request_json FROM personal_dispatches WHERE state IN ('replying','preparing')"
            ).fetchall():
                options = json.loads(row["options_json"])
                with speaking(request_language(db, row["request_json"], row["id"])):
                    if options and options[0].get("id") == "create":
                        _move(db, row["id"], "choice", t("准备时中断了，请核对后继续。"), options)
                    else:
                        _move(db, row["id"], "failed", t("上次处理已中断，请核对后重试。"))
            for row in db.execute(
                "SELECT d.id,d.request_json FROM personal_dispatches d LEFT JOIN runs r ON r.id=d.run_id "
                "WHERE d.state='held' AND (r.id IS NULL OR r.status NOT IN ('waiting_input','waiting_approval'))"
            ).fetchall():
                with speaking(request_language(db, row[1], row[0])):
                    _move(db, row[0], "failed", t("上次补充未生效，请重新选择工作。"))
            for row in db.execute(
                "SELECT r.id,r.updated_at FROM runs r JOIN personal_work w ON w.session_id=r.session_id "
                "LEFT JOIN personal_entries e ON e.result_run_id=r.id WHERE e.id IS NULL "
                "AND r.status IN ('succeeded','failed','stopped','canceled','interrupted') ORDER BY r.updated_at"
            ).fetchall():
                _record_result(db, row[0], row[1])
                changed(db, row[0])

    def work_sessions(self):
        with self.database.read_transaction() as db:
            return {row[0] for row in db.execute("SELECT session_id FROM personal_work")}

    def notices_since(self, moment):
        with self.database.read_transaction() as db:
            return recent_notices(db, int(moment.timestamp() * 1000))

    def recent(self, mid, model_id, project_id=None):
        return PersonalTurnRepository(self.database).recent(mid, model_id, project_id)
