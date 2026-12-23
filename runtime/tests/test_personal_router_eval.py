"""The router eval runs offline: it must keep working without a provider."""

from __future__ import annotations

from datetime import datetime, timedelta
import json
from pathlib import Path
import sys

from eidos_runtime.model.client import ModelResponse, ModelToolCall
from eidos_runtime.model.config import DEFAULT_MODEL_ID

REPO_ROOT = Path(__file__).resolve().parents[2]
# `eval/` lives at the repository root, outside the `runtime` pytest path.
if str(REPO_ROOT) not in sys.path:
    sys.path.append(str(REPO_ROOT))

from eval import personal_router  # noqa: E402


class _Oracle:
    """Proposes each case's expected route, addressed by the keys the router supplied."""

    def __init__(self, cases):
        self.cases = {case["message"]: case for case in cases}
        self.client = self

    def __call__(self, model, *, lightest_reasoning):
        return self

    def close(self):
        pass

    def complete(self, messages, cancel, stream, **_):
        context = json.loads(messages[0]["content"])
        case = self.cases[context["message"]]
        action, work = case["expected"]
        if action in {"remember", "forget"}:
            notes = {m["title"]: m["key"] for m in context["memories"]}
            target = notes[case["notes"][work]] if work else None
            memory = {"op": "save" if action == "remember" else "forget", "title": "新笔记", "text": "用户的新习惯"}
            route = {"action": "answer", "memory": {k: v for k, v in {**memory, "target": target}.items() if v}}
            return ModelResponse(tool_calls=(ModelToolCall("eval", "submit_route", route),))
        if action == "remind":
            at = (datetime.now().astimezone() + timedelta(days=1)).isoformat()
            return _route({"action": "answer", "reminder": {"text": "交房租", "at": at}})
        if action in {"reschedule", "unschedule"}:
            target = next(s["key"] for s in context["schedules"] if s["title"] == case["schedules"][work])
            change = {"op": "update", "cron": "0 10 * * *"} if action == "reschedule" else {"op": "delete"}
            return _route({"action": "answer", "schedule": {**change, "target": target}})
        if action == "search":
            return _route({"action": "explain", "search": [case["message"]]})
        keys = {c["title"]: c["key"] for c in context["candidates"]}
        route = {"action": action, "text": "好的。" if action in {"answer", "clarify"} else None,
                 "title": "新工作" if action == "new_work" else None,
                 "target": keys[case["works"][work]] if work else None}
        return _route({k: v for k, v in route.items() if v is not None})


def _route(arguments):
    return ModelResponse(tool_calls=(ModelToolCall("eval", "submit_route", arguments),))


def test_router_eval_scores_offline_and_keeps_every_correct_route():
    cases = list(personal_router.cases())
    with personal_router.router(_Oracle(cases)) as predict:
        wrong = {case["id"]: actual for case in cases
                 if (actual := predict(case, DEFAULT_MODEL_ID)) != case["expected"]}
    # Runtime checks may only correct a route, never break a right one.
    assert wrong == {}


def test_router_eval_baselines_run_without_a_provider(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["personal_router.py"])
    personal_router.main()
    out = capsys.readouterr().out
    assert "last work only" in out and "explicit reply only" in out
