# ruff: noqa: F811 — the `server` fixture is shared with test_personal.
"""What the assistant may do with a message: keep notes, set reminders, change works and carry files."""

from io import StringIO
import json
import subprocess
import threading
import time
from uuid import uuid4

import pytest

from eidos_runtime.application import personal as gates
from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.domain.personal import PersonalRead, PersonalReset
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.model.config import DEFAULT_MODEL_ID, default_profile_snapshot
from eidos_runtime.protocol.response_server import ResponseActionRuntimeServer
from eidos_runtime.sandbox.seatbelt import SeatbeltSelfTestResult
from test_personal import (  # noqa: F401
    FakeWeb, click_params, deliver, global_notes, note_body, personal_tasks, reply_to, route, rpc, saved_names, send,
    server, tomorrow_at, wait,
)


def router_context(app):
    return json.loads(app.model.contexts[-1][0]["content"])


def pasted(app, text="甲方每月十五日付款 QWERTY-77"):
    prepared = rpc(app, "input/prepare", kind="text", source="clipboard", label="粘贴的合同", text=text)
    return prepared.get("reference", prepared)["id"]


def run_saw(app, text):
    return text in json.dumps(app.model.contexts[-1], ensure_ascii=False, default=str)


# ---- notes

@pytest.mark.parametrize(("text", "body"), [
    ("Remember that I'm allergic to peanuts", "用户对花生过敏\n"),
    ("我对花生过敏，请记住", "用户对花生过敏\n"),
    ("我换工作了。记住我对花生过敏", "用户对花生过敏\n"),
])
def test_ways_of_asking_to_remember_are_kept(server, text, body):
    server.model.responses = [
        route(action="answer", text="好，记住了。", memory={"op": "save", "title": "过敏", "text": "用户对花生过敏"})]
    assert reply_to(server, text, 2).text == "记下了：你对花生过敏。"
    assert note_body(server, global_notes(server)["过敏"].path) == body


def test_a_claim_to_remember_is_never_shown_unless_it_was_saved(server):
    server.model.responses = [
        route(action="answer", text="好的，我记住了，你对花生过敏。"),
        route(action="answer", text="好的，我会记住的。"),
        route(action="answer", text="好的。"),
    ]
    ask = reply_to(server, "我对花生过敏", 2)
    assert ask.text == "要我把这件事记下来吗？" and not global_notes(server)
    # A yes keeps the statement it answers, in the user's own words.
    assert reply_to(server, "好的", 4).text == "记下了：你对花生过敏。"
    assert [note_body(server, n.path) for n in global_notes(server).values()] == ["用户对花生过敏\n"]
    assert reply_to(server, "谢谢", 6).text == "好的。"


@pytest.mark.parametrize(("text", "answer"), [
    ("忘记密码了怎么办？", "点登录页的「忘记密码」。"),
    ("删除 git 远程分支的命令是什么？", "git push origin --delete 分支名。"),
    ("记住单词有什么好方法？", "分散复习最有效。"),
    ("别忘了带伞用英语怎么说？", "Don't forget your umbrella."),
])
def test_questions_about_forgetting_or_remembering_are_answered(server, text, answer):
    server.model.responses = [
        route(action="answer", memory={"op": "save", "title": "花生过敏", "text": "用户对花生过敏"}),
        route(action="answer", text=answer),
    ]
    reply_to(server, "记住我对花生过敏", 2)
    assert reply_to(server, text, 4).text == answer
    assert set(global_notes(server)) == {"花生过敏"}


def test_a_new_fact_joins_a_note_instead_of_replacing_it(server):
    server.model.responses = [
        route(action="answer", memory={"op": "save", "title": "饮食", "text": "用户对花生过敏"}),
        route(action="answer", memory={"op": "save", "target": "M1", "text": "用户不吃香菜"}),
        # Same title without a target: the router never saw that a note exists.
        route(action="answer", memory={"op": "save", "title": "饮食", "text": "用户不喝咖啡"}),
        route(action="answer", memory={"op": "save", "target": "M1", "text": "用户改喝茶"}),
        route(action="answer", memory={"op": "forget", "target": "M1"}),
        route(action="answer", memory={"op": "forget", "target": "M1"}),
    ]
    reply_to(server, "记住我对花生过敏", 2)
    assert reply_to(server, "记住我不吃香菜", 4).text == "记下了：你不吃香菜。"
    reply_to(server, "记一下，我不喝咖啡", 6)
    path = global_notes(server)["饮食"].path
    assert note_body(server, path) == "用户对花生过敏\n用户不吃香菜\n用户不喝咖啡\n"
    # Even a correction cannot drop the other facts of a longer note.
    reply_to(server, "记住我改喝茶了", 8)
    assert note_body(server, path).splitlines() == ["用户对花生过敏", "用户不吃香菜", "用户不喝咖啡", "用户改喝茶"]
    assert "用户改喝茶" in global_notes(server)["饮食"].summary
    # Forgetting one fact never removes the whole note without asking.
    ask = reply_to(server, "忘掉我不吃香菜这件事", 10)
    assert ask.text.startswith("「饮食」里不止一件事") and set(global_notes(server)) == {"饮食"}
    rpc(server, "personal/send", **click_params(ask))
    assert wait(server, lambda s: len(s.entries) == 12).entries[-1].text == "好，已经忘掉「饮食」了。"
    assert not global_notes(server)


def test_a_claimed_deletion_that_did_not_happen_is_not_shown(server):
    server.model.responses = [route(action="answer", text="好的，已经帮你删掉了。")]
    assert reply_to(server, "把桌面上的旧截图删掉", 2).text == "我还没有删任何东西。你想删的是哪一项？"


# ---- reminders

def test_a_reminder_can_be_completed_by_answering_the_question(server):
    server.model.responses = [
        route(action="answer", text="好的，我会提醒你。"),
        route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)}),
        route(action="answer", reminder={"text": "起床", "at": tomorrow_at(7)}),
        route(action="answer", text="不客气。", reminder={"text": "起床", "at": tomorrow_at(7)}),
    ]
    assert reply_to(server, "提醒我交房租", 2).text == "你想让我几点提醒你什么？"
    assert reply_to(server, "明天上午9点", 4).text.startswith("好，明天 9:00 提醒你交房租。")
    assert reply_to(server, "明天早上7点叫我起床", 6).text == "好，明天 7:00 提醒你起床。"
    assert reply_to(server, "谢谢", 8).text == "不客气。"
    assert sorted(t.prompt for t in personal_tasks(server)) == ["交房租", "起床"]


def test_a_reminder_just_shown_can_be_put_off(server):
    server.model.responses = [
        route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)}),
        route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(10)}),
    ]
    reply_to(server, "明天9点提醒我交房租", 2)
    deliver(server, personal_tasks(server)[0])
    wait(server, lambda s: s.entries[-1].text == "提醒你：交房租")
    assert reply_to(server, "过一小时再说", 5).text == "好，明天 10:00 提醒你交房租。"


def test_a_promise_to_remind_without_a_reminder_is_not_shown(server):
    server.model.responses = [route(action="answer", text="好的，我会在早上提醒你。")]
    assert reply_to(server, "明早有个会", 2).text == "你想让我几点提醒你什么？"
    assert not personal_tasks(server)


@pytest.mark.parametrize(("cron", "kept"), [
    ("0 9 * * 7", "0 9 * * 0"), ("0 9 * * SUN", "0 9 * * 0"), ("0 9 * * mon-fri", "0 9 * * 1-5"),
    ("0 9 * * sat-sun", "0 9 * * 0,6"), ("0 9 * * 1,7", "0 9 * * 0,1"), ("0 9 * * 0-7", "0 9 * * *"),
    ("0 9 * * 1-5", "0 9 * * 1-5"), ("0 9 1 * *", "0 9 1 * *"),
])
def test_weekday_names_and_seven_are_accepted(cron, kept):
    assert gates._cron(cron) == kept
    assert gates._schedule_of(None, cron)[1].expression == kept
    assert gates._schedule_of(None, "0 9 * * someday") is None


def test_deleting_a_reminder_is_not_mistaken_for_forgetting_a_note(server):
    server.model.responses = [
        route(action="answer", reminder={"text": "交周报", "cron": "0 9 * * 1"}),
        route(action="answer", schedule={"op": "delete", "target": "S1"}),
    ]
    reply_to(server, "每周一9点提醒我交周报", 2)
    send(server, "忘掉交周报的提醒吧")
    ask = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    assert ask.prompt == "要删除「交周报」吗？"


def scheduled_task(app, **fields):
    from eidos_runtime.protocol.automations import AutomationDesktopRequest

    send(app, "每天早上给我一份简报", intent="new")
    origin = wait(app, lambda s: any(e.kind == "result" for e in s.entries)).works[0]
    return app._automation_application().execute(AutomationDesktopRequest.model_validate({
        "mode": "create", "kind": "cron", "name": "早间简报", "prompt": "整理今天的简报，只列三条，附来源。",
        "schedule": {"expression": "0 8 * * *"}, "model": {"modelId": DEFAULT_MODEL_ID}, **fields,
    }), context_session_id=origin.session_id, operation_id=str(uuid4()),
        full_access_confirmation="full-access-v1" if fields.get("approvalMode") == "full_access" else None).automation


def schedules(app, clock=None):
    from eidos_runtime.runtime.automation_scheduler import AutomationScheduler

    return AutomationScheduler(app._automation_application().repository, app._launch_automation, lambda: True,
                               lambda: None, **({"clock": clock} if clock else {}))


def lines(app):
    return [e.text for e in app.personal.dispatch(PersonalRead()).entries if e.kind == "reply"]


def test_running_a_reminder_now_shows_it_and_keeps_its_time(server):
    server.model.responses = [route(action="answer", reminder={"text": "交周报", "cron": "0 9 * * 1"})]
    reply_to(server, "每周一9点提醒我交周报", 2)
    (task,) = personal_tasks(server)
    for count in (1, 2):
        rpc(server, "schedule/runNow", id=task.id, operationId=str(uuid4()))
        assert wait(server, lambda s, count=count: [e.text for e in s.entries].count("提醒你：交周报") == count)
    deliver(server, task, "2026-12-21T01:00:00+00:00")  # Its own time still works.
    assert lines(server)[-1].startswith("提醒你：交周报（原定 ")
    assert personal_tasks(server) == [task]


def test_a_reminder_that_cannot_be_written_does_not_block_the_next_one(server, monkeypatch):
    server.model.responses = [route(action="answer", reminder={"text": "交周报", "cron": "0 9 * * 1"})]
    reply_to(server, "每周一9点提醒我交周报", 2)
    (task,) = personal_tasks(server)

    def fail(*args, **kwargs):
        raise OSError("disk")

    with monkeypatch.context() as patch:
        patch.setattr("eidos_runtime.persistence.automations.AutomationRepository.deliver", fail)
        deliver(server, task, "2026-12-21T00:00:00+00:00")
    assert lines(server)[-1] == "「交周报」这次没能提醒。"
    deliver(server, task, "2026-12-28T00:00:00+00:00")
    assert lines(server)[-1].startswith("提醒你：交周报")


def test_a_reminder_claimed_when_eidos_stopped_is_shown_after_the_restart(start):
    from datetime import datetime, timedelta, timezone

    first = start(ScriptedModel([route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)})]))
    reply_to(first, "明天9点提醒我交房租", 2)
    (task,) = personal_tasks(first)
    first._automation_application().repository.claim(task.id, datetime.fromisoformat(task.schedule.run_at).isoformat())
    first.close()  # Claimed, never written.
    again = start(ScriptedModel([]))
    assert wait(again, lambda s: s.entries[-1].text == "提醒你：交房租")
    due = datetime.fromisoformat(task.schedule.run_at).astimezone(timezone.utc)
    schedules(again).tick(due + timedelta(minutes=1))
    assert lines(again).count("提醒你：交房租") == 1
    assert personal_tasks(again)[0].status == "PAUSED"


def test_a_reminder_missed_by_a_day_is_not_dropped_silently(server):
    from datetime import datetime, timedelta

    server.model.responses = [route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)})]
    reply_to(server, "明天9点提醒我交房租", 2)
    (task,) = personal_tasks(server)
    due = datetime.fromisoformat(task.schedule.run_at)
    schedules(server).tick(due + timedelta(hours=20))
    assert lines(server)[-1] == f"「交房租」原定 {due.month}月{due.day}日 9:00，那时 Eidos 没在运行，所以没有提醒。"
    schedules(server).tick(due + timedelta(hours=21))
    assert len(lines(server)) == 2


@pytest.mark.parametrize("from_chat", [True, False])
def test_a_scheduled_task_that_cannot_start_is_reported_where_it_was_arranged(server, from_chat):
    server.model.responses = [ModelResponse(text="安排好了。")]
    task = scheduled_task(server)
    app = server._automation_application()
    if not from_chat:
        with server.store.database.transaction() as db:
            db.execute("UPDATE scheduled_tasks SET config_json=json_remove(config_json,'$.createdFromSessionId')")
    first = app.repository.claim(task.id, "2026-12-21T00:00:00+00:00")
    app.repository.finish(first.id, "上次执行未结束", skipped=True)
    assert not lines(server)  # A skipped time is not a failure.
    second = app.repository.claim(task.id, "2026-12-22T00:00:00+00:00")
    app.repository.finish(second.id, "任务模型已不可用，请重新选择模型。", pause=True)
    app.repository.finish(second.id, "任务模型已不可用，请重新选择模型。", pause=True)
    wanted = ["「早间简报」这次没能执行：任务模型已不可用，请重新选择模型。已先暂停。"] if from_chat else []
    assert lines(server) == wanted
    assert personal_tasks(server)[0].status == "PAUSED"


def test_changing_a_scheduled_task_keeps_its_instruction(server):
    server.model.responses = [
        ModelResponse(text="安排好了。"),
        route(action="answer", schedule={"op": "update", "target": "S1", "text": "加上科技新闻"}),
        route(action="answer", schedule={"op": "update", "target": "S1", "cron": "0 9 * * *"}),
    ]
    scheduled_task(server)
    assert reply_to(server, "简报里加上科技新闻", 4).text == "好，「早间简报」要求里加上了：加上科技新闻。"
    (task,) = personal_tasks(server)
    assert task.name == "早间简报"
    assert task.prompt.startswith("整理今天的简报，只列三条，附来源。") and task.prompt.endswith("加上科技新闻")
    assert reply_to(server, "简报改到9点", 6).text == "好，「早间简报」时间改成每天 9:00。"


def test_chat_never_changes_a_full_access_task(server):
    server.model.responses = [
        ModelResponse(text="安排好了。"),
        route(action="answer", schedule={"op": "update", "target": "S1", "text": "删除旧文件"}),
    ]
    before = scheduled_task(server, approvalMode="full_access")
    reply = reply_to(server, "简报里顺便删除旧文件", 4)
    assert "完全访问权限" in reply.text and "定时任务页面" in reply.text
    assert personal_tasks(server) == [before]


def test_a_reminder_and_its_reply_are_saved_together(server, monkeypatch):
    from threading import Event

    from eidos_runtime.domain.personal import PersonalSend, ReminderProposal

    app = server.personal
    request = PersonalSend(operationId=str(uuid4()), modelId=DEFAULT_MODEL_ID, text="明天9点提醒我交房租")
    mid = app.repo.receive(request)["messageId"]
    attempt = app.repo.next()["attempt"]

    def crash(*args, **kwargs):
        raise RuntimeError("crash")

    with monkeypatch.context() as patch:
        patch.setattr(app.repo, "answer_in", crash)
        with pytest.raises(RuntimeError):
            app._remind(mid, attempt, request, ReminderProposal(text="交房租", at=tomorrow_at(9)), Event(), Event())
    assert not personal_tasks(server)  # No reminder exists that the chat never mentioned.
    # The time in the next proposal may differ. It is one reminder either way.
    app._remind(mid, attempt, request, ReminderProposal(text="交房租", at=tomorrow_at(10)), Event(), Event())
    assert [t.prompt for t in personal_tasks(server)] == ["交房租"]


def test_a_question_about_reminders_is_answered(server):
    listing = "你有一个提醒：每周一 9:00 我会提醒你交周报。"
    server.model.responses = [
        route(action="answer", reminder={"text": "交周报", "cron": "0 9 * * 1"}),
        route(action="answer", text=listing),
        route(action="answer", text="好，明天我会提醒你交周报。"),
        route(action="answer", text="好，明天我会提醒你看看交周报的进度。"),
        route(action="answer", reminder={"text": "。", "at": tomorrow_at(9)}),
    ]
    reply_to(server, "每周一9点提醒我交周报", 2)
    assert reply_to(server, "我有哪些提醒？", 4).text == listing
    # The same words are a false promise when the message asks for another reminder.
    assert reply_to(server, "明天也提醒我交周报", 6).text == "你想让我几点提醒你什么？"
    assert reply_to(server, "明天提醒我看看交周报的进度", 8).text == "你想让我几点提醒你什么？"
    assert reply_to(server, "明天9点提醒我", 10).text == "你想让我几点提醒你什么？"
    assert len(personal_tasks(server)) == 1


def test_a_one_time_reminder_ends_once_it_is_shown(server):
    server.model.responses = [route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)})]
    reply_to(server, "明天9点提醒我交房租", 2)
    (task,) = personal_tasks(server)
    application = server._automation_application()
    # 立即执行 shows it early. The planned time still counts.
    server._deliver_reminder(application, application.repository.claim(task.id, "manual:now").id)
    assert application.repository.read(task.id).status == "ACTIVE"
    server._deliver_reminder(application, application.repository.claim(task.id, task.schedule.run_at).id)
    ended = application.repository.read(task.id)
    assert (ended.status, ended.pause_reason) == ("PAUSED", "one_shot_fired")


@pytest.mark.parametrize(("text", "fact"), [
    ("帮我记录一下：今天体重 65 公斤", "今天体重 65 公斤"), ("记住我们周五开会", "我们周五开会"),
    ("记住我喜欢喝茶", "用户喜欢喝茶"),
])
def test_a_note_keeps_the_words_of_the_request(text, fact):
    assert gates._memory_fact(text) == fact


# ---- names

@pytest.mark.parametrize("text", ["不客气，以后有事随时叫我～", "好的，以后随时叫我就好。"])
def test_an_offer_of_help_is_not_a_name(text):
    assert gates._claimed_name(text, set()) is None


def test_names_of_others_do_not_rename_the_assistant(server):
    intro = "我叫小美，今年七岁，喜欢画画。"
    server.model.responses = [
        route(action="answer", text=intro),
        route(action="answer", text="好可爱的名字。", assistantName="阿福"),
        route(action="answer", text="你可以说：我叫李雷，是一名设计师。"),
        route(action="answer", text="好的，以后我就叫阿福。", assistantName="阿福"),
    ]
    assert reply_to(server, "我女儿的名字叫小美，帮她写一句自我介绍", 2).text == intro
    assert reply_to(server, "我家猫叫阿福", 4).text == "好可爱的名字。"
    assert reply_to(server, "面试时怎么介绍自己", 6).text.startswith("你可以说：我叫李雷")
    assert saved_names(server) == ("", "")
    reply_to(server, "以后就叫阿福吧", 8)
    assert saved_names(server) == ("阿福", "")


# ---- changes to works

@pytest.mark.parametrize(("text", "refusal"), [
    ("别动", True), ("先别改了", True), ("不对", True), ("不要改", True),
    ("别动格式，把标题改短一点", False), ("不对，应该是三月", False), ("不要改标题，只改正文", False),
    ("不是这个月的数据，换成上个月的", False), ("登录页的报错提示不对，帮我修一下", False),
    ("检查一下登录代码有没有问题，不要改代码", False), ("优化首页样式，别动导航栏", False),
    ("查一下会议纪要是不是在那个共享文件夹里", False), ("Review my login code but do not change the API", False),
])
def test_only_a_bare_refusal_stops_a_change(text, refusal):
    assert bool(gates._REFUSAL.fullmatch(text)) is refusal


def test_a_change_with_a_limit_reaches_the_work(server):
    server.model.responses = [
        ModelResponse(text="初稿"), route(action="follow_up", target="W1"), ModelResponse(text="标题改短了"),
    ]
    send(server, "写周报", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "别动格式，把标题改短一点")
    assert wait(server, lambda s: s.entries[-1].text == "标题改短了")


def test_a_named_work_is_not_asked_about_again(server):
    server.model.responses = [
        ModelResponse(text="初稿一"), ModelResponse(text="初稿二"),
        route(action="follow_up", target="W1"), ModelResponse(text="改完了"),
    ]
    send(server, "幸存者偏差视频脚本", intent="new")
    first = wait(server, lambda s: len(s.entries) == 2).works[0]
    send(server, "容错率视频脚本", intent="new")
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "幸存者偏差那个视频脚本改短一点")
    snap = wait(server, lambda s: s.entries[-1].text == "改完了")
    assert snap.entries[-1].work_id == first.id


def test_a_follow_up_keeps_the_works_manual_approval(server):
    server.model.responses = [
        ModelResponse(text="初稿"), route(action="follow_up", target="W1"), ModelResponse(text="改完"),
    ]
    send(server, "整理合同", intent="new", approvalMode="manual")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "再改短一点")  # The chat box itself defaults to automatic review.
    snap = wait(server, lambda s: s.entries[-1].text == "改完")
    assert snap.works[0].approval_mode == "manual"


def test_a_work_that_finishes_while_routing_still_gets_the_follow_up(server):
    finish, routing, release = threading.Event(), threading.Event(), threading.Event()
    texts = iter(["周报初稿", "加了下周计划"])

    def complete(context, cancel, emit, *, required_tool=None, **kwargs):
        if required_tool == "submit_route":
            routing.set()
            assert release.wait(10)
            return route(action="follow_up", target="W1")
        text = next(texts)
        if text == "周报初稿":
            assert finish.wait(10)
        emit(text)
        return ModelResponse(text=text)

    server.model.complete = complete
    send(server, "写周报", intent="new")
    wait(server, lambda s: s.works and s.works[0].status == "running")
    send(server, "周报里再加一段下周计划")
    assert routing.wait(5)
    finish.set()
    wait(server, lambda s: s.works[0].status == "succeeded")
    release.set()
    snap = wait(server, lambda s: s.entries[-1].text == "加了下周计划")
    assert not any(e.state == "failed" for e in snap.entries)


def git(cwd, *args):
    subprocess.run(["git", "-c", "user.email=t@example.com", "-c", "user.name=T", *args], cwd=cwd, check=True,
                   capture_output=True)


@pytest.fixture
def project(server, tmp_path):
    from eidos_runtime.persistence.worktrees import ProjectWorktreeRepository

    root = tmp_path / "website"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    (root / "README.md").write_text("base\n")
    git(root, "add", "README.md")
    git(root, "commit", "-qm", "initial")
    return ProjectWorktreeRepository(server.store.database).get_or_create_project(root)


def test_a_project_work_is_found_without_choosing_the_project_again(server, project):
    server.model.responses = [
        ModelResponse(text="登录页改好了"),
        route(action="lookup", target="W1"),
        route(action="follow_up", target="W1"),
        ModelResponse(text="按钮改大了"),
    ]
    send(server, "改登录页", intent="new", projectId=project.id)
    wait(server, lambda s: len(s.entries) == 2)
    assert reply_to(server, "登录页改完了吗", 4).text.startswith("改登录页 · ")
    assert [c["title"] for c in router_context(server)["candidates"]] == ["改登录页"]
    # A change outside the chosen scope is confirmed first unless the work is what the chat is about.
    send(server, "登录页的按钮再大一点")
    assert wait(server, lambda s: s.entries[-1].text == "按钮改大了")


def test_a_work_of_another_model_can_still_be_checked_and_stopped(server):
    held = threading.Event()

    def complete(context, cancel, emit, *, required_tool=None, **kwargs):
        if required_tool:
            pytest.fail("Another model's work must not be sent to this one.")
        held.set()
        while not cancel.is_set():
            cancel.wait(0.02)
        return ModelResponse(text="")

    server.model.complete = complete
    send(server, "整理竞品报告", intent="new")
    assert held.wait(5)
    with server.store.database.transaction() as db:
        db.execute("UPDATE runs SET model_id='another-model'")
    reply = reply_to(server, "竞品报告进度怎么样", 3)
    assert reply.text == "整理竞品报告 · 进行中。它用的是另一个模型，要接着改请先切回那个模型。"
    send(server, "停掉竞品报告")
    ask = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    rpc(server, "personal/resolve", operationId=str(uuid4()), messageId=ask.id, choiceId=ask.choices[0].id,
        expectedRevision=ask.revision)
    assert wait(server, lambda s: any(e.text == "已停止「整理竞品报告」。" for e in s.entries))


# ---- files

@pytest.mark.parametrize(("parts", "expected"), [
    (["这份合同怎么样？"], "new_work"),
    (["这份合同怎么样？", "风险在哪里？"], "new_work"),
    (["这份合同怎么样？", "风险在哪里？", "发给客户"], "clarify"),
    (["评价合同", "分析风险"], "clarify"),
])
def test_unexpected_material_parts_never_drop_an_action(parts, expected):
    text = "这份合同怎么样？风险在哪里？"
    if len(parts) == 1:
        text = parts[0]
    elif len(parts) == 3:
        text += "发给客户"
    proposal = gates.RouteProposal(action="clarify", parts=parts)
    result = gates._material_route(proposal, text, None)
    assert result.action == expected and not result.parts


def test_a_material_proposal_cannot_change_memory_or_ignore_a_project_choice():
    proposal = gates.RouteProposal(action="new_work", memory={"op": "save", "title": "姓名", "text": "名字"})
    result = gates._material_route(proposal, "帮我看这张表", None)
    assert result.action == "clarify" and not result.memory
    proposal = gates.RouteProposal(action="new_work", needs_project=True, parts=["整理这个项目"])
    result = gates._material_route(proposal, "整理这个项目", None)
    assert result.needs_project and not result.parts


@pytest.mark.parametrize("action", ["clarify", "new_work", "explain"])
def test_questions_on_one_image_reach_one_work_intact(server, tmp_path, action):
    from PIL import Image

    path = tmp_path / "trip.png"
    Image.new("RGB", (32, 32), "white").save(path)
    prepared = rpc(server, "input/prepare", kind="image", source=str(path), origin="clipboard")
    ref = prepared.get("reference", prepared)["id"]
    server.model.profile_snapshot = default_profile_snapshot(DEFAULT_MODEL_ID).model_copy(update={"supports_images": True})
    parts = ["这是一份去新疆的路由攻略，你帮我看看怎么样？", "然后那个滑雪场怎么样？"]
    server.model.responses = [
        route(action=action, parts=parts if action != "explain" else []),
        ModelResponse(text="行程和雪场建议"),
    ]
    send(server, "".join(parts), referenceIds=[ref])
    snap = wait(server, lambda s: s.entries[-1].kind == "result")
    (work,) = snap.works
    assert server.store.approval_user_evidence(work.run_id) == ("".join(parts),)
    assert len(server.model.contexts) == 2
    assert not any(item.get("inputImage") for item in server.model.contexts[0])
    assert sum(bool(item.get("inputImage")) for item in server.model.contexts[1]) == 1
    (tool,) = server.model.tool_definitions_history[0]
    fields = tool.parameters_json_schema["properties"]
    assert set(fields["action"]["enum"]) == {"clarify", "new_work", "follow_up"}
    assert not {"parts", "memory", "schedule", "reminder", "search"}.intersection(fields)


def test_independent_actions_ask_about_material_without_authorizing_both(server):
    server.model.responses = [
        route(action="new_work", parts=["整理合同", "把邮件发给客户"]),
        route(action="new_work", title="合同摘要", relatesTo="H1"),
        ModelResponse(text="整理好了。"),
    ]
    send(server, "整理合同，另外把邮件发给客户", referenceIds=[pasted(server)])
    ask = wait(server, lambda s: s.entries[-1].kind == "reply")
    assert ask.entries[-1].question and not ask.works
    send(server, "只整理合同")
    done = wait(server, lambda s: s.entries[-1].kind == "result")
    assert run_saw(server, "QWERTY-77")
    assert server.store.approval_user_evidence(done.works[0].run_id) == ("只整理合同",)
    assert done.entries[1].question.closed


@pytest.mark.parametrize("action", ["new_work", "answer"])
def test_short_joint_reply_resumes_a_material_question(server, action):
    server.model.responses = [
        route(action="clarify", text="你想先看费用还是行程？"),
        route(action=action, text="这两个都不错。"),
        ModelResponse(text="一起分析好了。"),
    ]
    send(server, "分析一下旅行计划", referenceIds=[pasted(server)])
    wait(server, lambda s: s.entries[-1].kind == "reply")
    send(server, "两个一起看")
    done = wait(server, lambda s: s.entries[-1].kind == "result")
    assert done.entries[1].question.closed and run_saw(server, "QWERTY-77")
    assert run_saw(server, "分析一下旅行计划")


@pytest.mark.parametrize("related", [None, "H99"])
def test_unrelated_new_work_immediately_after_a_file_question_gets_no_material(server, related):
    server.model.responses = [
        route(action="clarify", text="要我怎么整理？"),
        route(action="new_work", title="太阳系", relatesTo=related),
        ModelResponse(text="科普短文。"),
    ]
    send(server, "整理一下这份合同", referenceIds=[pasted(server)])
    wait(server, lambda s: s.entries[-1].kind == "reply")
    send(server, "写一篇介绍太阳系的科普短文")
    done = wait(server, lambda s: s.entries[-1].kind == "result")
    assert not run_saw(server, "QWERTY-77") and not run_saw(server, "整理一下这份合同")
    assert not done.entries[1].question.closed


def test_files_are_not_inherited_across_projects(server, project):
    server.model.responses = [
        route(action="clarify", text="要看哪一项？"),
        route(action="new_work", title="网站"),
        ModelResponse(text="检查好了。"),
    ]
    send(server, "整理这份合同", referenceIds=[pasted(server)])
    wait(server, lambda s: s.entries[-1].kind == "reply")
    send(server, "检查登录页", projectId=project.id)
    wait(server, lambda s: s.entries[-1].kind == "result")
    assert not json.loads(server.model.contexts[1][0]["content"])["attachmentsWaiting"]
    assert not run_saw(server, "QWERTY-77")


def test_two_linked_clarifications_keep_material_and_the_initial_goal(server):
    server.model.responses = [
        route(action="clarify", text="重点看哪一部分？"),
        route(action="clarify", relatesTo="H1", text="希望按什么顺序？"),
        route(action="new_work", title="付款节点", relatesTo="H1"),
        ModelResponse(text="整理好了。"),
    ]
    send(server, "整理这份采购合同", referenceIds=[pasted(server)])
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "列出付款节点")
    wait(server, lambda s: len(s.entries) == 4)
    send(server, "按日期排序")
    snap = wait(server, lambda s: s.entries[-1].kind == "result")
    assert snap.entries[1].question.closed and snap.entries[3].question.closed
    assert all(run_saw(server, word) for word in ("整理这份采购合同", "列出付款节点", "按日期排序", "QWERTY-77"))
    assert server.store.approval_user_evidence(snap.works[0].run_id) == ("按日期排序",)


def test_a_click_during_routing_claims_the_material_only_once(server):
    started, resume = threading.Event(), threading.Event()
    server.model.responses = [
        route(action="clarify", text="需要什么？", options=["摘要"]),
        route(action="new_work", title="付款日期", relatesTo="H1"),
        route(action="new_work", title="摘要"),
        ModelResponse(text="摘要写好了。"),
    ]
    complete = server.model.complete

    def pause(*args, **kwargs):
        if len(server.model.contexts) == 1:
            started.set()
            assert resume.wait(5)
        return complete(*args, **kwargs)

    server.model.complete = pause
    send(server, "帮我看看合同", referenceIds=[pasted(server)])
    ask = wait(server, lambda s: len(s.entries) == 2).entries[-1]
    send(server, "付款日是哪天？")
    try:
        assert started.wait(5)
        rpc(server, "personal/send", **click_params(ask))
    finally:
        resume.set()
    snap = wait(server, lambda s: s.entries[-1].text == "摘要写好了。")
    assert snap.entries[2].state == "failed" and not snap.entries[2].attachments
    assert len(snap.works) == 1 and run_saw(server, "QWERTY-77")
    assert server.store.approval_user_evidence(snap.works[0].run_id) == ("摘要",)


@pytest.mark.parametrize("pick", [True, False])
def test_files_survive_a_clarifying_question(server, pick):
    server.model.responses = [
        route(action="clarify", text="要我怎么整理？", options=["列出付款日期", "写成一页摘要"]),
        route(action="new_work", title="付款日期", relatesTo=None if pick else "H1"),
        ModelResponse(text="每月十五日。"),
    ]
    send(server, "整理一下这份合同", referenceIds=[pasted(server)])
    ask = wait(server, lambda s: s.entries[-1].kind == "reply").entries[-1]
    if pick:
        rpc(server, "personal/send", **click_params(ask))
    else:
        send(server, "列一下付款日期就行")
    wait(server, lambda s: s.entries[-1].text == "每月十五日。")
    assert json.loads(server.model.contexts[1][0]["content"])["attachmentQuestion"] == "H1"
    assert run_saw(server, "QWERTY-77") and run_saw(server, "整理一下这份合同")


def test_files_do_not_follow_an_unrelated_message(server):
    server.model.responses = [
        route(action="clarify", text="要我怎么整理？"),
        route(action="answer", text="今天多云。"),
        route(action="new_work", title="请假条"),
        ModelResponse(text="请假条写好了。"),
    ]
    send(server, "整理一下这份合同", referenceIds=[pasted(server)])
    wait(server, lambda s: s.entries[-1].kind == "reply")
    assert reply_to(server, "今天天气怎么样", 4).text == "今天多云。"
    send(server, "帮我写一张请假条")
    wait(server, lambda s: s.entries[-1].text == "请假条写好了。")
    assert not run_saw(server, "QWERTY-77")


def test_a_new_attachment_can_share_a_topic_with_older_works(server):
    server.model.responses = [
        ModelResponse(text="第一份"), ModelResponse(text="第二份"),
        route(action="new_work", title="本次行程"),
        ModelResponse(text="本次建议"),
    ]
    for count, title in ((2, "春节滑雪场攻略"), (4, "周末滑雪场攻略")):
        send(server, title, intent="new")
        wait(server, lambda s, count=count: len(s.entries) == count)
    send(server, "这份行程怎么样？那个滑雪场呢？", referenceIds=[pasted(server)])
    snap = wait(server, lambda s: s.entries[-1].text == "本次建议")
    assert len(snap.works) == 3 and run_saw(server, "QWERTY-77")


def test_files_follow_the_work_picked_from_a_question(server):
    server.model.responses = [
        ModelResponse(text="初稿一"), ModelResponse(text="初稿二"),
        route(action="follow_up", target="W1"),
        ModelResponse(text="加好了"),
    ]
    for count, title in ((2, "幸存者偏差视频脚本"), (4, "容错率视频脚本")):
        send(server, title, intent="new")
        wait(server, lambda s, count=count: len(s.entries) == count)
    send(server, "把这份材料加到那个脚本里", referenceIds=[pasted(server)])
    ask = wait(server, lambda s: len(s.entries) == 6).entries[-1]
    assert set(ask.suggestions) == {"幸存者偏差视频脚本", "容错率视频脚本"}
    rpc(server, "personal/send", **click_params(ask))
    wait(server, lambda s: s.entries[-1].text == "加好了")
    assert run_saw(server, "QWERTY-77")


def test_a_question_about_a_file_opens_it_in_a_work(server):
    server.model.responses = [route(action="explain"), ModelResponse(text="每月十五日。")]
    send(server, "这份里付款日是哪天？", referenceIds=[pasted(server)])
    snap = wait(server, lambda s: s.entries[-1].text == "每月十五日。")
    assert snap.works and run_saw(server, "QWERTY-77")


# ---- answers

def test_an_answer_that_mentions_a_token_is_not_cut_off(server):
    before, after = "配置文件这样写：\n", "\n其他字段保持默认即可。"

    def complete(context, cancel, emit, *, required_tool=None, **kwargs):
        if required_tool:
            return route(action="explain")
        for part in (before, "tok", "en", ": ", "abc", "123", after):
            emit(part)
        return ModelResponse(text=before + "token: abc123" + after)

    server.model.complete = complete
    send(server, "配置文件怎么写")
    entry = wait(server, lambda s: len(s.entries) == 2 or s.entries[0].state == "failed").entries[-1]
    assert entry.text == before + "[REDACTED:secret_assignment]" + after
    shown = "".join(m["params"]["text"] for m in map(json.loads, server.output.getvalue().splitlines())
                    if m.get("method") == "personal/replyDelta")
    assert shown == entry.text and "abc" not in shown


def test_an_answer_with_a_credential_keeps_what_came_before_it(server):
    server.model.responses = [
        route(action="explain"),
        ModelResponse(text="先创建密钥。\n示例：sk-abcdefghijklmnopqrst 然后保存。"),
    ]
    reply = reply_to(server, "怎么配置密钥", 2)
    assert "sk-abcdef" not in reply.text and reply.text.endswith("（后面的内容里有密钥，没有显示。）")


def test_one_unsafe_source_link_does_not_lose_the_answer(server):
    server.personal.web = FakeWeb([
        {"n": 1, "title": "说明", "url": "https://a.example/ds-160-application-guide-2026", "excerpt": "x"},
        {"n": 2, "title": "官网", "url": "https://b.example/", "excerpt": "y"},
    ])
    server.model.responses = [
        route(action="explain", search=["签证 预约"]), ModelResponse(text="先填表 [1]，再预约 [2]。"),
    ]
    assert reply_to(server, "签证怎么预约", 2).text == "先填表 [1]，再预约 [2]。\n\n[2] [官网](<https://b.example/>)"


def test_an_answer_cut_by_the_length_limit_is_kept(server):
    server.model.responses = [route(action="explain"), ModelResponse(text="一、准备食材。" * 60, finish_reason="length")]
    reply = reply_to(server, "详细讲讲怎么做一桌年夜饭", 2)
    assert reply.text.startswith("一、准备食材。" * 60) and "继续" in reply.text


def test_a_long_result_is_read_whole_when_the_user_asks_about_it(server):
    body = "第一条。" * 200 + "第三条：地铁七号线停运 ZXCV-31。" + "第四条。" * 200
    server.model.responses = [
        ModelResponse(text=body), route(action="explain"), ModelResponse(text="七号线检修。"),
    ]
    send(server, "整理今天的简报", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    reply_to(server, "第三条展开讲讲", 4)
    assert run_saw(server, "ZXCV-31")


# ---- replies to earlier lines

def test_reminders_and_interrupted_lines_can_be_replied_to(server):
    server.model.responses = [
        route(action="answer", reminder={"text": "交房租", "at": tomorrow_at(9)}),
        route(action="answer", text="房租是每月一号交。"),
        route(action="explain"),
    ]
    reply_to(server, "明天9点提醒我交房租", 2)
    deliver(server, personal_tasks(server)[0])
    notice = wait(server, lambda s: s.entries[-1].text == "提醒你：交房租").entries[-1]
    send(server, "这个是什么意思？", replyToEntryId=notice.id)
    wait(server, lambda s: s.entries[-1].text == "房租是每月一号交。")
    held, original = threading.Event(), server.model.complete

    def complete(context, cancel, emit, *, required_tool=None, **kwargs):
        if required_tool:
            return original(context, cancel, emit, required_tool=required_tool, **kwargs)
        emit("第一段。\n")
        held.set()
        while not cancel.is_set():
            cancel.wait(0.02)
        raise RuntimeError("canceled")

    server.model.complete = complete
    send(server, "讲讲租房合同")
    assert held.wait(5)
    entry = server.personal.dispatch(PersonalRead()).entries[-1]
    rpc(server, "personal/cancel", messageId=entry.id, attemptId=entry.attempt_id, operationId=str(uuid4()))
    stopped = wait(server, lambda s: s.entries[-1].text.endswith("（已停止）")).entries[-1]
    server.model.complete = lambda *a, **k: route(action="answer", text="接着说第二段。")
    send(server, "接着讲", replyToEntryId=stopped.id)
    assert wait(server, lambda s: s.entries[-1].text == "接着说第二段。")


def test_a_reply_refused_for_its_model_says_so(server):
    from eidos_runtime.domain.personal import PersonalSend

    server.model.responses = [route(action="answer", text="第一条回复")]
    entry = reply_to(server, "问答一", 2)
    with pytest.raises(ApplicationError, match="另一个模型") as refused:
        server.personal.dispatch(PersonalSend(
            operationId=str(uuid4()), modelId="gpt-6.3-astra", text="什么意思", replyToEntryId=entry.id))
    assert refused.value.code == "PERSONAL_REPLY_OTHER_MODEL"  # Desktop shows its own text for this code.


def test_a_message_can_be_split_after_picking_an_option(server):
    server.model.responses = [
        route(action="answer", text="需要我做什么？", options=["翻译行程，再写请假邮件"]),
        route(action="clarify", parts=["翻译行程", "写请假邮件"]),
        route(action="answer", text="行程翻译好了。"),
    ]
    ask = reply_to(server, "帮帮我", 2)
    rpc(server, "personal/send", **click_params(ask))
    choice = wait(server, lambda s: s.entries[-1].state == "choice").entries[-1]
    rpc(server, "personal/resolve", operationId=str(uuid4()), messageId=choice.id, choiceId=choice.choices[0].id,
        expectedRevision=choice.revision)
    assert wait(server, lambda s: s.entries[-1].text == "行程翻译好了。")


# ---- quitting, failing and resetting

@pytest.fixture
def start(tmp_path, monkeypatch):
    monkeypatch.setenv("EIDOS_PROJECTLESS_ROOT", str(tmp_path / "home"))
    monkeypatch.setattr("eidos_runtime.protocol.server.run_seatbelt_self_test",
                        lambda *a, **k: SeatbeltSelfTestResult(True, ("test",), ()))
    apps = []

    def make(model):
        app = ResponseActionRuntimeServer(StringIO(), data_directory=tmp_path / "data", model=model)
        apps.append(app)
        rpc(app, "initialize", client={"name": "test", "version": "1"}, protocolVersion=1)
        return app

    yield make
    for app in apps:
        app.close()


@pytest.mark.parametrize("phase", ["route", "explain"])
def test_quitting_settles_the_inbox_and_reads_a_waiting_message_again(start, phase):
    reached = threading.Event()

    class Blocking(ScriptedModel):
        def complete(self, context, cancel, on_text_delta, *, required_tool=None, **kwargs):
            if phase == "explain" and required_tool:
                return route(action="explain")
            if phase == "explain":
                on_text_delta("第一段。\n")
            reached.set()
            while not cancel.is_set():
                cancel.wait(0.02)
            raise RuntimeError("canceled")

    first = start(Blocking([]))
    send(first, "上海是省会吗")
    assert reached.wait(5)
    started = time.monotonic()
    first.close()
    assert time.monotonic() - started < 10
    # Nothing of the inbox is still running, and no late write can follow.
    assert not first.personal._running and not first.personal._stops and not first.personal._partial
    again = start(ScriptedModel([route(action="answer", text="上海是直辖市。")]))
    if phase == "route":
        # The message had not started anything, so it is simply read again.
        assert wait(again, lambda s: s.entries[-1].text == "上海是直辖市。")
    else:
        snap = wait(again, lambda s: s.entries[0].state == "failed")
        assert snap.entries[-1].text == "第一段。\n\n\n（回复中断）"


def test_a_new_work_can_be_retried_after_its_folder_failed(server, tmp_path):
    home = tmp_path / "home"
    home.mkdir(mode=0o700, exist_ok=True)
    titles = iter(["整理会议纪要", "会议纪要整理", "本周会议纪要"])

    def complete(context, cancel, emit, *, required_tool=None, **kwargs):
        if required_tool:
            return route(action="new_work", title=next(titles))
        emit("done")
        return ModelResponse(text="done")

    server.model.complete = complete
    home.chmod(0o500)
    try:
        send(server, "把会议内容整理成纪要")
        failed = wait(server, lambda s: s.entries[0].state == "failed").entries[0]
    finally:
        home.chmod(0o700)
    rpc(server, "personal/resolve", operationId=str(uuid4()), messageId=failed.id, choiceId="retry",
        expectedRevision=failed.revision)
    snap = wait(server, lambda s: s.entries[-1].text == "done")
    assert [w.title for w in snap.works] == ["整理会议纪要"]


def test_reset_removes_nothing_while_a_worktree_has_changes(server, project):
    from pathlib import Path

    server.model.responses = [ModelResponse(text="A 完成"), ModelResponse(text="B 完成")]
    send(server, "写周报", intent="new")
    wait(server, lambda s: len(s.entries) == 2)
    send(server, "改登录页", intent="new", projectId=project.id, executionMode="worktree")
    snap = wait(server, lambda s: s.entries[-1].text == "B 完成")
    worktree = next(w for w in snap.works if w.worktree)
    (Path(worktree.location) / "README.md").write_text("changed\n")
    with pytest.raises(ApplicationError, match="改登录页") as refused:
        server.personal.dispatch(PersonalReset(operationId=str(uuid4())))
    assert refused.value.code == "PERSONAL_WORKTREE_HAS_CHANGES"
    after = server.personal.dispatch(PersonalRead())
    assert len(after.works) == 2 and len(after.entries) == 4
    git(worktree.location, "checkout", "README.md")
    rpc(server, "personal/reset", operationId=str(uuid4()))
    assert not server.personal.dispatch(PersonalRead()).works


def test_a_helpers_approval_is_shown_with_its_work(server):
    fetch = ModelResponse(tool_calls=(ModelToolCall("fetch", "web_fetch", {"url": "https://example.com/"}),))

    def complete(context, cancel, emit, **kwargs):
        if any(c.get("type") == "tool_result" for c in context):
            emit("结束")
            return ModelResponse(text="结束")
        users = [c for c in context if c.get("role") == "user" or c.get("type") == "user"]
        if "HELPER-TASK" in json.dumps(users, ensure_ascii=False):
            return fetch
        return ModelResponse(tool_calls=(ModelToolCall("spawn", "spawn_agent", {
            "taskName": "inspect", "message": "HELPER-TASK 查一下酒店价格", "role": "explorer"}),))

    server.model.profile_snapshot = default_profile_snapshot(DEFAULT_MODEL_ID)
    server.model.complete = complete
    send(server, "规划酒店", intent="new", approvalMode="manual")
    # The card is committed before the request the client answers is registered.
    snap = wait(server, lambda s: server.supervisor.pending_approvals and any(a.status == "pending" for a in s.approvals))
    (approval,) = [a for a in snap.approvals if a.status == "pending"]
    # It belongs to the work the user sees, although another run raised it.
    assert approval.work_id == snap.works[0].id and approval.run_id != snap.works[0].run_id
    (request,) = server.supervisor.pending_approvals
    server.output.truncate(0)
    server.dispatch({"jsonrpc": "2.0", "id": request, "result": {"decision": "reject"}})
    snap = wait(server, lambda s: s.works[0].status == "succeeded")
    assert not any(a.status == "pending" for a in snap.approvals)


def test_files_are_shown_once_with_the_result(server, project):
    server.model.responses = [
        route(action="new_work", title="周报"),
        ModelResponse(tool_calls=(ModelToolCall("d", "declare_outputs", {
            "outputs": [{"path": "README.md", "title": "周报"}]}),)),
        ModelResponse(text="周报写好了。"),
        route(action="lookup", target="W1"),
    ]
    send(server, "写一份周报", projectId=project.id)
    snap = wait(server, lambda s: s.entries[-1].text == "周报写好了。")
    assert [bool(e.files) for e in snap.entries] == [False, False, True]
    assert reply_to(server, "周报写完了吗", 5).files  # Asking for a work's status still hands over its file.
