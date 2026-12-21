"""Score only proposals, with synthetic context and no execution tools.

PYTHONPATH=runtime uv run --locked python eval/personal_router.py
Add --online --model NAME to send the synthetic prompts to a configured provider.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from eidos_runtime.application.personal import PersonalApplication
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.personal import PersonalSend, PersonalWork
from eidos_runtime.model.config import MODEL_CATALOG, ModelConfigStore
from eidos_runtime.model.gateway import ModelGateway
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel


def cases():
    path = Path(__file__).parent / "cases" / "personal-router.jsonl"
    for line in path.read_text().splitlines():
        case = json.loads(line)
        assert case["expected"][1] is None or case["expected"][1] in case["works"]
        yield case


@contextmanager
def router(lease):
    """predict(case, model) with a synthetic inbox. lease(model, lightest_reasoning=...) supplies the model."""
    with TemporaryDirectory() as folder:
        store = SessionStore(Path(folder) / "data")
        try:
            store.initialize()
            # The routing method has no Session, tool or Run admission capability.
            app = PersonalApplication(store, None, None, None, None, lease, lambda text: text)
            app.repo.save_usage = lambda *_: None  # Synthetic messages have no dispatch row.

            def predict(case, model):
                works = [
                    PersonalWork(
                        id=k,
                        session_id=k,
                        title=title,
                        location="",
                        revision=1,
                        status="running",
                        updated_at=0,
                        approval_mode="manual",
                        completed=False,
                        needs_check=False,
                        worktree=False,
                        files=[],
                    )
                    for k, title in case["works"].items()
                ]
                # The same row shape as PersonalTurnRepository.recent, newest first.
                app.repo.recent = lambda *_: [
                    {"id": f"{case['id']}-h{i}", "work": "A", "kind": "user", "text": t, "result_run_id": None}
                    for i, t in enumerate(reversed(case["history"]))
                ]
                request = PersonalSend(operation_id=case["id"], model_id=model, text=case["message"])
                proposal, target, _ = app._route(
                    case["id"], "eval", request, works, case.get("reply"), Event(), Event()
                )
                return [proposal.action, target.id if target else None]

            yield predict
        finally:
            store.close()


@contextmanager
def model_router():
    configs = ModelConfigStore()
    configs.initialize()
    kernel = RuntimeAsyncKernel()
    kernel.start()
    try:
        gateway = ModelGateway(configs, async_kernel=kernel)

        def lease(model, *, lightest_reasoning):
            config = configs.get(model)
            if not config:
                raise ValueError("model not configured")
            return gateway.acquire_lease(
                config, reasoning_selection=MODEL_CATALOG.lightest_reasoning_selection(model, config=config)
            )

        with router(lease) as predict:
            yield predict
    finally:
        kernel.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--online", action="store_true")
    parser.add_argument("--model", action="append", default=[])
    parser.add_argument("--repeat", type=int, default=1, choices=range(1, 11))
    args = parser.parse_args()
    if bool(args.model) != args.online:
        parser.error("--online and --model must be specified together")
    examples = list(cases())
    assert len({c["id"] for c in examples}) == 60
    assert set(Counter(c["group"] for c in examples).values()) == {10}

    def score(label, predict):
        totals = Counter()
        for c in examples:
            try:
                actual = predict(c)
            except Exception as error:
                print(c["id"], type(error).__name__, str(error)[:120])
                actual = ["error", None]
            if actual != c["expected"] and args.online:
                print(c["id"], label, actual, c["expected"])
            totals[c["split"]] += 1
            totals[c["split"] + "_correct"] += int(actual == c["expected"])
        print(label, dict(totals))

    score("last work only", lambda _: ["follow_up", "A"])
    score("explicit reply only", lambda c: ["follow_up", c["reply"]] if c.get("reply") else ["clarify", None])
    if args.online:
        with model_router() as predict:
            for model in args.model:
                for n in range(args.repeat):
                    score(f"{model} #{n + 1}", lambda c: predict(c, model))


if __name__ == "__main__":
    main()
