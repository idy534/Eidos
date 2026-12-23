"""Question ownership, per-turn history and read models for the personal inbox."""

from __future__ import annotations

import json
import re
from uuid import uuid4

from eidos_runtime.db.database import Repository
from eidos_runtime.i18n import t
from eidos_runtime.domain.personal import (
    PersonalRefused,
    PersonalActivities,
    PersonalActivity,
    PersonalActivityDetail,
    PersonalOption,
    PersonalQuestion,
    PersonalStep,
)


def publish_question(db, entry_id, work_id, text, suggestions, targets=()):
    if not text and not suggestions and not targets:
        return
    revision = None
    if work_id:
        revision = db.execute(
            "SELECT revision FROM personal_work WHERE id=?", (work_id,)
        ).fetchone()[0]
    options = [
        {"id": str(uuid4()), "label": label}
        for label in dict.fromkeys(suggestions)
        if label.strip()
    ]
    if targets:
        options = [
            {"id": str(uuid4()), "label": target["label"], "target": target} for target in targets
        ]
    db.execute(
        "INSERT INTO personal_questions(entry_id,work_id,work_revision,question,options_json) VALUES(?,?,?,?,?)",
        (
            entry_id,
            work_id,
            revision,
            text or "",
            json.dumps(options, ensure_ascii=False),
        ),
    )


def read_question(db, entry_id):
    row = db.execute(
        "SELECT q.*,w.revision AS current_revision FROM personal_questions q "
        "LEFT JOIN personal_work w ON w.id=q.work_id WHERE q.entry_id=?",
        (entry_id,),
    ).fetchone()
    if not row:
        return None
    return PersonalQuestion(
        id=entry_id,
        revision=row["revision"],
        text=row["question"],
        options=[
            PersonalOption(id=x["id"], label=x["label"])
            for x in json.loads(row["options_json"])
        ],
        closed=bool(
            row["superseded"]
            or row["answered_by"]
            or row["work_revision"] != row["current_revision"]
        ),
        selected_id=row["selected_id"],
    )


# Result entries do not have their own dispatch. Read the originating message,
# never the newest session response, to reconstruct the user's point of reference.
# A result started in the session itself has no inbox message. Only expose it
# to the router when the user explicitly replies to that visible result.
_HISTORY = """
    FROM personal_entries e
    LEFT JOIN personal_run_details a ON a.run_id=e.result_run_id
    LEFT JOIN personal_dispatches d ON d.id=CASE e.kind WHEN 'reply' THEN e.source_id
        WHEN 'result' THEN a.message_id ELSE e.id END
    LEFT JOIN personal_entries u ON u.id=d.id
    LEFT JOIN runs r ON r.id=e.result_run_id
    LEFT JOIN personal_work w ON w.id=coalesce(d.work_id,
        (SELECT id FROM personal_work WHERE session_id=r.session_id))
    LEFT JOIN sessions s ON s.id=w.session_id
    LEFT JOIN worktrees t ON t.id=s.worktree_id
    LEFT JOIN personal_questions q ON q.entry_id=e.id
    WHERE (d.state IN ('sent','answered') OR
        (e.id=:source AND (e.kind='reply' OR e.kind='result' AND w.id IS NOT NULL)))
      AND coalesce(r.model_id,json_extract(d.request_json,'$.modelId'),:model)=:model
      AND (coalesce(s.project_id,t.project_id,json_extract(d.request_json,'$.projectId')) IS :project
        OR (e.id=:source AND d.id IS NULL AND r.id IS NULL))
      AND e.seq<=:visible
"""


def _texts(db, rows):
    """Rows with the text the user saw. A result is the whole answer, not only its closing note."""
    from eidos_runtime.persistence.personal import _result

    read = []
    for row in rows:
        row = dict(row)
        if row["kind"] == "result":
            row["text"] = _result(db, row["result_run_id"]) if row["run_status"] == "succeeded" else ""
        read.append(row)
    return read


def _scope(db, mid, model, project):
    row = db.execute(
        "SELECT coalesce(l.visible_through,e.seq-1),l.source_entry_id FROM personal_entries e "
        "LEFT JOIN personal_turn_links l ON l.message_id=e.id WHERE e.id=?",
        (mid,),
    ).fetchone()
    return dict(model=model, project=project, visible=row[0] if row else 0, source=row[1] if row else None)


# A reply that turns something down never picks an option. English words must stand alone.
_NEGATION = re.compile(
    r"不要|不是|不选|别改|别动|停止|取消|算了|改选|不对"
    r"|\b(?:no|not|don'?t|do not|stop|cancel|never ?mind|forget it|instead|neither|none|wrong)\b", re.I)
# Words of a reply that name no option, even when a label contains them.
_PLAIN_WORDS = {"the", "it", "to", "a", "an", "of", "on", "in", "and", "or", "one", "yes", "ok", "okay", "please"}
_ORDINAL = re.compile(
    r"\s*(?:就)?选?第(?P<cjk>[一二三四五1-5])(?:条|项|个|种|份)(?:吧)?(?:[，,。！!].*)?\s*")
_ENGLISH_ORDINALS = ("first", "second", "third", "fourth", "fifth")
_ORDINAL_EN = re.compile(
    r"\s*(?:(?:i'?ll (?:take|go with)|let'?s (?:go with|do|use)|go with|choose|pick|select|use)\s+)?"
    r"(?:the\s+)?(?:(?P<word>first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th)(?:\s+(?:one|option|item|choice))?"
    r"|(?:option|number|choice|#)\s*(?P<number>[1-5]))(?:\s+please)?(?:[.!,;:].*)?\s*", re.I)


def _mentions(label, text):
    """Whether the label contains the reply. Latin text must match whole words."""
    if len(text) < 2 or text.casefold() in _PLAIN_WORDS:
        return False
    if not text.isascii():
        return text in label
    return bool(re.search(r"(?<![A-Za-z0-9])" + re.escape(text) + r"(?![A-Za-z0-9])", label, re.I))


def _ordinal(text, count):
    """The option a reply such as 第二个 or "the second one" points at."""
    if match := _ORDINAL.fullmatch(text):
        index = "一二三四五12345".index(match["cjk"]) % 5
    elif match := _ORDINAL_EN.fullmatch(text):
        word = (match["word"] or "").casefold()
        if word == "last":
            index = count - 1
        elif word:
            index = _ENGLISH_ORDINALS.index(word) if word in _ENGLISH_ORDINALS else int(word[0]) - 1
        else:
            index = int(match["number"]) - 1
    else:
        return None
    return index if 0 <= index < count else None


def _option_index(text, options):
    for i, opt in enumerate(options):
        if opt["label"].strip().casefold() == text.strip().casefold():
            return i
    if _NEGATION.search(text):
        return None
    if options and "target" in options[0]:
        candidates = [i for i, opt in enumerate(options) if _mentions(opt["label"], text.strip())]
        if len(candidates) == 1:
            return candidates[0]
    return _ordinal(text, len(options))


_WITHDRAW = re.compile(
    r"(?:(?:算了|never ?mind)[，,\s]*)?(?:取消(?:这次)?(?:修改|调整|操作)?|不用改了|不改了|别改了|不要改了|算了"
    r"|cancel(?: (?:that|this|it|the (?:change|edit|update)))?|never ?mind|forget it"
    r"|don'?t change (?:it|that|anything)|leave it(?: as (?:it )?is)?)"
    r"[。.！!\s]*", re.I,
)


def receive_link(db, mid, req) -> bool:
    """Bind a visible reply and report a withdrawal handled in this transaction."""
    seq = db.execute("SELECT seq FROM personal_entries WHERE id=?", (mid,)).fetchone()[
        0
    ]
    visible = min(
        seq - 1,
        req.visible_through_seq if req.visible_through_seq is not None else seq - 1,
    )
    source = req.reply_to_entry_id
    scope = dict(model=req.model_id, project=req.project_id, visible=visible)
    if source:
        if not db.execute(
            "SELECT 1 " + _HISTORY + " AND e.id=:source", {**scope, "source": source}
        ).fetchone():
            if db.execute("SELECT 1 " + _HISTORY.replace(":project", "coalesce(s.project_id,t.project_id,"
                          "json_extract(d.request_json,'$.projectId'))") + " AND e.id=:source",
                          {**scope, "source": source}).fetchone():
                raise PersonalRefused("PERSONAL_REPLY_OTHER_PROJECT", "这条回复属于另一个项目，请先切换到那个项目再回复。")
            if db.execute("SELECT 1 FROM personal_entries WHERE id=? AND seq<=?", (source, visible)).fetchone():
                raise PersonalRefused("PERSONAL_REPLY_OTHER_MODEL", "这条回复来自另一个模型，请先切回原来的模型再回复。")
            raise PersonalRefused("PERSONAL_REPLY_EXPIRED", "引用已失效，请查看最新的回复。")
    selected = req.option_id
    withdrawn = False
    if req.question_id:
        q = read_question(db, source)
        if not q or q.closed or q.revision != req.expected_question_revision:
            raise PersonalRefused("PERSONAL_REPLY_EXPIRED", "这个问题已经更新，请查看最新回复。")
        if not any(o.id == selected and o.label == req.text for o in q.options):
            raise ValueError("选项和原回复不一致。")
    elif (
        req.intent == "auto"
        and not req.target_work_id
        and not req.reference_ids
        and not req.excerpt
        and req.approval_mode != "full_access"
        and req.execution_mode == "local"
    ):
        # Only the immediately preceding turn can interpret bare text as a
        # selection. Older questions require a click or an explicit reply.
        rows = db.execute(
            "SELECT e.id,e.seq,q.options_json "
            + _HISTORY
            + " AND q.answered_by IS NULL AND q.superseded=0 AND q.work_revision IS w.revision "
            "AND (:source IS NULL OR e.id=:source) ORDER BY e.seq DESC LIMIT 24",
            {**scope, "source": source},
        )
        row = rows.fetchone()
        if row and (source or row["seq"] == visible):
            options = json.loads(row["options_json"])
            if options and "target" in options[0] and _WITHDRAW.fullmatch(req.text.strip()):
                source = row["id"]
                db.execute(
                    "UPDATE personal_questions SET superseded=1,revision=revision+1 WHERE entry_id=?",
                    (source,),
                )
                withdrawn = True
            else:
                idx = _option_index(req.text, options)
                # A bare ordinal may match multiple open questions. Never
                # resolve that ambiguity by recency alone.
                if idx is not None and not any(
                    _option_index(req.text, json.loads(other["options_json"])) is not None for other in rows
                ):
                    source, selected = row["id"], options[idx]["id"]
    if selected:
        changed = db.execute(
            "UPDATE personal_questions SET answered_by=?,selected_id=?,revision=revision+1 "
            "WHERE entry_id=? AND answered_by IS NULL AND superseded=0",
            (mid, selected, source),
        )
        if changed.rowcount != 1:
            raise PersonalRefused("PERSONAL_REPLY_EXPIRED", "这个选项已失效。")
    db.execute(
        "INSERT INTO personal_turn_links(message_id,visible_through,source_entry_id) VALUES(?,?,?)",
        (mid, visible, source),
    )
    return withdrawn


def publish_run_result(db, run_id, entry_id):
    # The normal tool controller has already validated, scanned and committed this result.
    # A later injected message invalidates an earlier declaration.
    row = db.execute(
        """SELECT a.work_id,tc.result_json FROM personal_run_details a
           JOIN runs r ON r.id=a.run_id AND r.status='succeeded' AND r.reconciliation_required=0
           JOIN items i ON i.run_id=r.id AND i.kind='tool_call' AND i.status='completed'
           JOIN tool_calls tc ON tc.item_id=i.id AND tc.status='completed'
           WHERE a.run_id=? AND tc.tool_name='suggest_follow_up'
           AND json_extract(tc.provenance_json,'$.sourceId')='eidos.personal'
           AND NOT EXISTS(SELECT 1 FROM items x WHERE x.run_id=i.run_id AND x.kind='user_message'
               AND x.status='completed' AND x.creation_seq>i.creation_seq)
           ORDER BY i.creation_seq DESC LIMIT 1""",
        (run_id,),
    ).fetchone()
    if not row:
        return
    from eidos_runtime.tools.personal_followup import FollowUp

    try:
        result = json.loads(row["result_json"])
        if result["outcome"] != "success":
            return
        proposal = FollowUp.model_validate(result["data"]["proposal"])
    except (ValueError, KeyError, TypeError):
        return  # Optional presentation cannot prevent a Run from finalizing.
    if proposal.question.strip():
        publish_question(
            db, entry_id, row["work_id"], proposal.question.strip(), proposal.options
        )
    db.execute(
        "UPDATE personal_run_details SET title=coalesce(nullif(?,''),title),summary=? WHERE run_id=?",
        (proposal.title, proposal.summary, run_id),
    )


class PersonalTurnRepository(Repository):
    def adjacent(self, mid, req):
        """Only unbound consecutive inputs in exactly the same execution scope can be grouped."""
        from eidos_runtime.domain.personal import PersonalSend

        if (
            req.intent != "auto"
            or req.reference_ids
            or req.reply_to_entry_id
            or req.target_work_id
            or req.excerpt
            or req.approval_mode == "full_access"
            or req.execution_mode != "local"
        ):
            return []
        exclude = {"text", "operation_id", "visible_through_seq"}
        total = len(req.text)
        group = []
        with self.database.read_transaction() as db:
            rows = db.execute(
                "SELECT e.text,e.source_id,d.*,l.source_entry_id FROM personal_entries e "
                "LEFT JOIN personal_dispatches d ON e.id=d.id LEFT JOIN personal_turn_links l ON l.message_id=d.id "
                "WHERE e.seq>(SELECT seq FROM personal_entries WHERE id=?) ORDER BY e.seq LIMIT 4",
                (mid,),
            )
            for row in rows:
                if (
                    row["state"] != "pending"
                    or row["revision"] != 1
                    or row["work_id"]
                    or row["source_entry_id"]
                    or row["source_id"]
                ):
                    break
                other = PersonalSend.model_validate_json(row["request_json"])
                total += 1 + len(other.text)
                if total > 8000 or other.model_dump(exclude=exclude) != req.model_dump(
                    exclude=exclude
                ):
                    break
                group.append(dict(row))
        return group

    def recent(self, mid, model, project=None):
        with self.database.read_transaction() as db:
            rows = db.execute(
                "SELECT e.id,e.seq,e.kind,e.result_run_id,e.text,r.status AS run_status,"
                "w.id AS work,q.question,q.options_json,"
                "q.answered_by,q.superseded,q.work_revision IS w.revision AS valid "
                + _HISTORY
                + " AND (r.status IS NULL OR r.status='succeeded') "
                "ORDER BY (e.id=:source) IS TRUE DESC, e.seq DESC LIMIT 16",
                _scope(db, mid, model, project),
            )
            return sorted(
                (row for row in _texts(db, rows) if row["text"]), key=lambda row: -row["seq"]
            )

    def asked(self, mid):
        """The assistant's reply this message directly follows or quotes, or None.

        Results and reminders that arrived in between do not end an exchange. Without a question,
        a reminder just shown is the reply, so 过会儿再说 has something to refer to.
        """
        with self.database.read_transaction() as db:
            scope = db.execute(
                "SELECT coalesce(l.visible_through,e.seq-1) AS visible,l.source_entry_id AS source "
                "FROM personal_entries e LEFT JOIN personal_turn_links l ON l.message_id=e.id WHERE e.id=?", (mid,),
            ).fetchone()
            if not scope:
                return None
            rows = db.execute(
                "SELECT e.id,e.kind,e.text,d.id AS message_id,d.state,d.request_json,coalesce(u.text,'') AS message,"
                "q.question AS asks, q.entry_id IS NOT NULL AND NOT q.superseded "
                "AND (q.answered_by IS NULL OR q.answered_by=:mid) AND q.work_revision IS w.revision AS available "
                "FROM personal_entries e LEFT JOIN personal_dispatches d ON d.id=e.source_id "
                "LEFT JOIN personal_entries u ON u.id=d.id LEFT JOIN personal_questions q ON q.entry_id=e.id "
                "LEFT JOIN personal_work w ON w.id=q.work_id "
                "WHERE e.kind<>'result' AND (e.id=:source OR :source IS NULL AND e.seq<=:visible) "
                "ORDER BY e.seq DESC LIMIT 6", {**dict(scope), "mid": mid},
            ).fetchall()
        notice = None
        for row in rows:
            if row["kind"] == "user":
                break
            reply = {**dict(row), "question": bool(row["asks"]) or row["text"].rstrip().endswith(("？", "?"))
                     or bool(re.search(r"告诉我|\b(?:tell me|let me know)\b", row["text"], re.I))}
            if row["message_id"] is None:
                notice = notice or reply
            elif row["state"] == "answered":
                return reply if reply["question"] or not notice else notice
            else:
                break
        return notice

    def binding(self, mid):
        with self.database.read_transaction() as db:
            return db.execute(
                "SELECT l.*,q.work_id,q.work_revision,q.answered_by,u.text AS original,"
                "(SELECT json_extract(o.value,'$.target') FROM json_each(q.options_json) o "
                " WHERE json_extract(o.value,'$.id')=q.selected_id) AS target "
                "FROM personal_turn_links l LEFT JOIN personal_questions q ON q.entry_id=l.source_entry_id "
                "LEFT JOIN personal_entries e ON e.id=q.entry_id LEFT JOIN personal_entries u ON u.id=e.source_id "
                "WHERE l.message_id=?",
                (mid,),
            ).fetchone()

    def link(self, mid, attempt, source, title):
        from eidos_runtime.persistence.personal import changed

        with self.database.transaction() as db:
            updated = db.execute(
                "UPDATE personal_turn_links SET source_entry_id=coalesce(source_entry_id,?),activity_title=? "
                "WHERE message_id=? AND EXISTS(SELECT 1 FROM personal_dispatches WHERE id=? AND attempt=? AND state='pending')",
                (source, title, mid, mid, attempt),
            )
            if updated.rowcount:
                changed(db, mid)

    def user_turns(self):
        """How many messages the user has sent since the inbox was created or last reset."""
        with self.database.read_transaction() as db:
            return db.execute("SELECT count(*) FROM personal_entries WHERE kind='user'").fetchone()[0]

    def is_personal(self, run_id):
        with self.database.read_transaction() as db:
            return bool(
                db.execute(
                    "SELECT 1 FROM personal_run_details WHERE run_id=?", (run_id,)
                ).fetchone()
            )

    def answers_in_chat(self, run_id):
        """The user reads this Run's reply in the personal chat: one sent from it, or a task it scheduled.

        A Run typed into the opened Session is not one, although its result also reaches the chat.
        """
        with self.database.read_transaction() as db:
            return bool(
                db.execute(
                    "SELECT 1 FROM personal_run_details WHERE run_id=:run UNION ALL "
                    "SELECT 1 FROM automation_run_origins o JOIN runs r ON r.id=o.run_id "
                    "JOIN personal_work w ON w.session_id=r.session_id WHERE o.run_id=:run",
                    {"run": run_id},
                ).fetchone()
            )

    def context(self, run_id):
        with self.database.read_transaction() as db:
            run = db.execute(
                "SELECT a.message_id,r.model_id,coalesce(s.project_id,t.project_id) AS project "
                "FROM personal_run_details a JOIN runs r ON r.id=a.run_id JOIN sessions s ON s.id=r.session_id "
                "LEFT JOIN worktrees t ON t.id=s.worktree_id WHERE a.run_id=?",
                (run_id,),
            ).fetchone()
            if not run:
                return None
            scope = _scope(db, run["message_id"], run["model_id"], run["project"])
            # Keep earlier clarifications as background only along the chain of questions
            # actually answered with these materials. Never infer a link from turn order.
            rows = db.execute(
                "WITH RECURSIVE sources(id,depth) AS ("
                " SELECT l.source_entry_id,1 FROM personal_turn_links l "
                " JOIN personal_dispatches m ON m.id=l.message_id LEFT JOIN input_mailbox b ON b.id=m.input_id "
                " WHERE m.run_id=:run AND m.state='sent' AND (m.input_id IS NULL OR b.status='injected') "
                " UNION ALL "
                " SELECT l.source_entry_id,x.depth+1 FROM sources x JOIN personal_entries p ON p.id=x.id "
                " JOIN personal_dispatches d ON d.id=p.source_id JOIN personal_turn_links l ON l.message_id=d.id "
                " JOIN personal_questions q ON q.entry_id=l.source_entry_id AND q.answered_by=d.id "
                " WHERE x.depth<4 AND p.kind='reply' AND (json_array_length(d.request_json,'$.referenceIds')>0 "
                " OR json_extract(d.request_json,'$.excerpt') IS NOT NULL)) "
                "SELECT e.kind,e.text,e.result_run_id,r.status AS run_status,"
                "coalesce(u.text,'') AS original,q.question,q.options_json,q.selected_id "
                + _HISTORY
                + " AND e.id IN (SELECT id FROM sources) "
                "ORDER BY e.seq DESC LIMIT 4",
                {**scope, "run": run_id},
            )
            materials = []
            for index, row in enumerate(_texts(db, rows)):
                options = json.loads(row["options_json"] or "[]")
                text = row["text"] or ""
                # The newest source is what the user is working from. Older ones are only background.
                limit = 12000 if index == 0 else 2400
                materials.append(
                    {
                        "user": row["original"][:1200],
                        "assistant": text
                        if len(text) <= limit
                        else text[: limit * 7 // 12] + "…" + text[-limit * 5 // 12 :],
                        "question": row["question"],
                        "options": [v["label"] for v in options],
                        "selected": next(
                            (
                                v["label"]
                                for v in options
                                if v["id"] == row["selected_id"]
                            ),
                            None,
                        ),
                    }
                )
            return materials

    def list_activities(self, request):
        with self.database.read_transaction() as db:
            rows = db.execute(
                _ACTIVITIES + " AND r.creation_seq<? AND (? IS NULL OR w.id=?) "
                "ORDER BY r.creation_seq DESC LIMIT ?",
                (
                    request.before or 2**63 - 1,
                    request.work_id,
                    request.work_id,
                    request.limit + 1,
                ),
            ).fetchall()
            return PersonalActivities(
                items=[_activity(row) for row in rows[: request.limit]],
                before=rows[-2]["creation_seq"] if len(rows) > request.limit else None,
            )

    def read_activity(self, request):
        from eidos_runtime.persistence.personal import _files

        with self.database.read_transaction() as db:
            row = db.execute(
                _ACTIVITIES + " AND r.id=?", (request.activity_id,)
            ).fetchone()
            if not row:
                raise ValueError("找不到这次活动。")
            rows = db.execute(
                "SELECT i.id,i.ordinal,i.kind,i.status,substr(i.content,1,32769) AS text,t.tool_name "
                "FROM items i LEFT JOIN tool_calls t ON t.item_id=i.id "
                "WHERE i.run_id=? AND i.session_id=? AND i.ordinal>? "
                "AND i.kind IN ('user_message','assistant_message','tool_call') AND coalesce(t.tool_name,'')<>'suggest_follow_up' "
                "ORDER BY i.ordinal LIMIT 25",
                (row["id"], row["session_id"], request.after),
            ).fetchall()
            steps = []
            files = _files(db, row["id"]) if not request.after else []
            size = sum(len(file.model_dump_json().encode()) for file in files)
            after = None
            for index, item in enumerate(rows):
                text = item["tool_name"] or item["text"] or ""
                if len(text) > 32768:
                    text = text[:32768] + t("…（完整内容请查看会话）")
                step = PersonalStep(
                    id=item["id"], kind=item["kind"], status=item["status"], text=text
                )
                size += len(step.model_dump_json().encode())
                if index and (index == 24 or size > 700_000):
                    after = rows[index - 1]["ordinal"]
                    break
                steps.append(step)
            if after is None:
                result = db.execute(
                    "SELECT id FROM personal_entries WHERE result_run_id=?",
                    (row["id"],),
                ).fetchone()
                question = read_question(db, result["id"]) if result else None
                if question:
                    # Replay only the question as it appeared in this turn. The user's
                    # subsequent choice belongs to a different activity.
                    steps.append(
                        PersonalStep(
                            id=question.id,
                            kind="follow_up",
                            status="completed",
                            text="\n".join(
                                [
                                    question.text,
                                    *(
                                        "• " + option.label
                                        for option in question.options
                                    ),
                                ]
                            ),
                        )
                    )
            return PersonalActivityDetail(
                activity=_activity(row), steps=steps, files=files, after=after
            )


_ACTIVITIES = """
    SELECT r.id,r.creation_seq,r.created_at,r.updated_at,r.session_id,r.status,r.reconciliation_required,
        w.id AS work_id,coalesce(a.title,nullif(substr(r.user_input,1,60),''),w.title) AS title,
        coalesce(a.summary, (SELECT substr(i.content,1,180) FROM items i
        WHERE i.run_id=r.id AND i.kind='assistant_message' AND i.status='completed'
        AND i.content<>'' ORDER BY i.creation_seq DESC LIMIT 1)) AS summary
    FROM runs r JOIN personal_work w ON w.session_id=r.session_id
    LEFT JOIN personal_run_details a ON a.run_id=r.id AND a.work_id=w.id
    WHERE (a.run_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM personal_entries e WHERE e.kind='result' AND e.result_run_id=r.id
    ))
"""


def _activity(row):
    return PersonalActivity(
        id=row["id"],
        work_id=row["work_id"],
        session_id=row["session_id"],
        title=row["title"],
        status=row["status"],
        summary=row["summary"] if row["status"] == "succeeded" else None,
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        needs_check=bool(row["reconciliation_required"]),
    )
