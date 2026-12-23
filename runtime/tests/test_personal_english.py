# ruff: noqa: F811 — the `server` fixture is shared with test_personal.
"""The assistant in English: what is asked in English is understood and answered in English,
also while the interface is Chinese."""

from types import SimpleNamespace

import pytest

from eidos_runtime.application import personal as gates
from test_personal import (  # noqa: F401
    deliver, global_notes, note_body, personal_tasks, reply_to, route, server, tomorrow_at, wait,
)

SAVE = {"op": "save", "title": "Allergy", "text": "The user is allergic to peanuts"}


@pytest.mark.parametrize("text", [
    "Remember that I'm allergic to peanuts",
    "Please keep in mind that I'm allergic to peanuts",
    "I'm allergic to peanuts, please remember that",
])
def test_ways_of_asking_to_remember_are_kept(server, text):
    server.model.responses = [route(action="answer", memory=SAVE)]
    assert reply_to(server, text, 2).text == "Noted: you're allergic to peanuts."
    assert note_body(server, global_notes(server)["Allergy"].path) == "The user is allergic to peanuts\n"


def test_a_claim_to_remember_is_confirmed_before_anything_is_saved(server):
    server.model.responses = [
        route(action="answer", text="Got it, I'll remember that you're allergic to peanuts."),
        route(action="answer", text="OK."),
    ]
    assert reply_to(server, "I'm allergic to peanuts", 2).text == "Do you want me to remember that?"
    assert not global_notes(server)
    assert reply_to(server, "Yes please", 4).text == "Noted: you're allergic to peanuts."
    assert [note_body(server, n.path) for n in global_notes(server).values()] == ["The user is allergic to peanuts\n"]


@pytest.mark.parametrize(("text", "answer"), [
    ("Do you remember what I said about peanuts?", "You said you're allergic to them."),
    ("How do I remember vocabulary better?", "Review it at spaced intervals."),
    ("What does “forget it” mean?", "It means never mind."),
])
def test_questions_about_memory_are_answered(server, text, answer):
    server.model.responses = [route(action="answer", memory=SAVE), route(action="answer", text=answer)]
    reply_to(server, "Remember that I'm allergic to peanuts", 2)
    assert reply_to(server, text, 4).text == answer
    assert set(global_notes(server)) == {"Allergy"}


def test_a_reminder_is_completed_by_answering_the_question_and_delivered_in_english(server):
    server.model.responses = [
        route(action="answer", text="Sure, I'll remind you."),
        route(action="answer", reminder={"text": "pay the rent", "at": tomorrow_at(9)}),
    ]
    assert reply_to(server, "Remind me to pay the rent", 2).text == "What should I remind you about, and when?"
    assert reply_to(server, "Tomorrow at 9am", 4).text == (
        "OK, I'll remind you tomorrow at 9:00: pay the rent. I can only remind you while Eidos is running.")
    (task,) = personal_tasks(server)
    deliver(server, task)
    assert wait(server, lambda s: s.entries[-1].text == "Reminder: pay the rent")


@pytest.mark.parametrize(("text", "reply", "kept"), [
    ("Let me know if 17 is a prime number", "Yes, 17 is prime, so you're all set.", True),
    ("Tell me what's on my calendar today", "You have a review scheduled at 3pm.", True),
    ("Tell me at 9 tomorrow to call home", "All set.", False),
    ("Tell me at 9 tomorrow to call home", "OK, scheduled for 9:00.", False),
])
def test_only_a_reply_claiming_a_reminder_is_replaced(text, reply, kept):
    routed = gates._gate_schedule(gates.RouteProposal(action="answer", text=reply), text, {})
    assert (routed.text == reply) is kept


@pytest.mark.parametrize(("text", "refusal"), [
    ("Don't change it", True), ("That's wrong", True), ("Leave it as is", True), ("Not that one", True),
    ("Don't change the title, only the body", False), ("That's wrong, it should be March", False),
])
def test_only_a_bare_refusal_stops_a_change(text, refusal):
    assert bool(gates._REFUSAL.fullmatch(text)) is refusal


@pytest.mark.parametrize(("reply", "name"), [
    ("From now on, call me Max!", "Max"),
    ("Sure, I am now called Ada.", "Ada"),
    ("Call me if you need anything.", None),
    ("Happy to help. Call me The Great.", None),
])
def test_a_reply_that_takes_a_name_is_noticed(reply, name):
    assert gates._claimed_name(reply, set()) == name


def test_work_titles_are_matched_by_whole_words():
    works = {"W1": SimpleNamespace(title="Weekly sales report"), "W2": SimpleNamespace(title="Travel plan for Tokyo")}
    assert gates._named("How is the sales report going?", works) == "W1"
    assert gates._named("Change the Tokyo trip", works) == "W2"
    # Part of a word, or a common word, names nothing.
    assert gates._named("Are you selling planes?", works) is None
    assert gates._named("Make one for me", works) is None


def test_a_word_two_titles_share_names_neither():
    drafts = [SimpleNamespace(title="Product launch script"), SimpleNamespace(title="Video script draft")]
    assert gates._ambiguous_works("Shorten the script", drafts) == drafts
    assert gates._ambiguous_works("Shorten the product launch script", drafts) == []
