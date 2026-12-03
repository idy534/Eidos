import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from eval.workflows.evidence import Outcome, collect
from eval.workflows.fixture_server import serve_fixtures, validate_fixtures
from eval.workflows.model_config import ModelProfile, load_chat_profile, matched_profile
from eval.workflows.report import write_report
from eval.workflows.run import run_case
from eval.workflows.scoring import rubric_score, score_case
from eval.workflows.suite import Case, save_json


class WorkflowTests(unittest.TestCase):
    def test_rejected_tool_output_is_scored_as_an_error(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            save_json(
                directory / "runtime.json",
                {
                    "incomplete": [],
                    "credentials": {"passed": True},
                    "record": {
                        "runId": "run",
                        "run": {"status": "succeeded"},
                        "exitCode": 0,
                        "workerExit": {"code": 0},
                    },
                },
            )
            save_json(
                directory / "trajectory.json",
                {
                    "toolCalls": [
                        {"id": "call", "run_id": "run", "arguments_json": "{}"}
                    ]
                },
            )
            save_json(
                directory / "items.json",
                [
                    {
                        "runId": "run",
                        "kind": "tool_call",
                        "status": "failed",
                        "toolCall": {
                            "id": "call",
                            "toolName": "mcp__fixture__read_stock",
                            "status": "failed",
                            "resultJson": json.dumps(
                                {
                                    "code": "sensitive_content_rejected",
                                    "outcome": "error",
                                    "data": {},
                                }
                            ),
                        },
                    },
                ],
            )
            case = Case.model_validate(
                {
                    "id": "sample",
                    "title": "Sample",
                    "prompt": "Read stock.",
                    "tools": [
                        {
                            "name": "read_stock",
                            "description": "Read stock",
                            "inputSchema": {"type": "object"},
                            "replies": [{"result": {}}],
                        }
                    ],
                    "checks": [{"kind": "tool_succeeded", "value": "read_stock"}],
                }
            )
            outcome = collect(directory)
            self.assertEqual(
                outcome.evidence["timeline"][0]["code"], "sensitive_content_rejected"
            )
            result = score_case(case, outcome, None, directory)
            self.assertEqual(result["score"], 0)
            self.assertFalse(result["passed"])

    def test_preflight_rejects_a_schema_runtime_would_drop(self):
        case = Case.model_validate(
            {
                "id": "sample",
                "title": "Sample",
                "prompt": "Read stock.",
                "tools": [
                    {
                        "name": "read_stock",
                        "description": "Read stock",
                        "inputSchema": {
                            "type": "object",
                            "properties": {"source": {"enum": ["warehouse"]}},
                            "additionalProperties": False,
                        },
                        "replies": [{"result": {}}],
                    }
                ],
                "checks": [{"kind": "tool_succeeded", "value": "read_stock"}],
            }
        )
        with self.assertRaisesRegex(ValueError, "JSON_SCHEMA_UNSUPPORTED"):
            validate_fixtures(case)

    def test_fixture_shutdown_preserves_a_case_timeout(self):
        case = Case.model_validate(
            {
                "id": "sample",
                "title": "Sample",
                "prompt": "Read stock.",
                "tools": [
                    {
                        "name": "read_stock",
                        "description": "Read stock",
                        "inputSchema": {
                            "type": "object",
                            "properties": {},
                            "additionalProperties": False,
                        },
                        "replies": [{"result": {}}],
                    }
                ],
                "checks": [{"kind": "tool_succeeded", "value": "read_stock"}],
            }
        )

        async def fail(directory):
            async with serve_fixtures(case, directory):
                raise TimeoutError("case budget")

        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(TimeoutError, "case budget"):
                asyncio.run(fail(Path(temp)))
            self.assertTrue((Path(temp) / "fixture-calls.json").is_file())

    def test_rubric_retries_incomplete_output_with_a_larger_budget(self):
        case = Case.model_validate(
            {
                "id": "sample",
                "title": "Sample",
                "prompt": "Answer",
                "rubric": "Evaluate accuracy.",
            }
        )
        profile = ModelProfile("Scorer", "model", "http://127.0.0.1", 16384, "")
        replies = [
            {"finishReason": "length", "vote": None},
            {"finishReason": "stop", "vote": '```json\n{"score":0.8}\n```'},
        ]
        with (
            tempfile.TemporaryDirectory() as temp,
            patch(
                "eval.workflows.scoring.request_vote", side_effect=replies
            ) as request,
        ):
            self.assertEqual(
                rubric_score(
                    case, {"answer": "Answer", "timeline": []}, profile, Path(temp)
                ),
                0.8,
            )
            self.assertEqual(
                [c.args[0]["maxOutputTokens"] for c in request.call_args_list],
                [8192, 12288],
            )
            self.assertTrue((Path(temp) / "judge.json").is_file())

    def test_profile_identity_allows_key_rotation_but_rejects_model_drift(self):
        profile = {
            "id": "profile",
            "name": "Model",
            "modelId": "engine-one",
            "url": "http://127.0.0.1:9010/v1/chat/completions",
            "apiKey": "first-key",
            "supportsToolCall": True,
            "custom": {"wireApi": "chat_completions"},
        }
        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(Path, "home", return_value=Path(temp)),
        ):
            config = Path(temp) / ".eidos" / "models.json"
            config.parent.mkdir()
            save_json(config, [profile])
            first = load_chat_profile("Model", require_tools=True)
            self.assertNotIn(profile["apiKey"], json.dumps(first.identity))
            save_json(config, [{**profile, "apiKey": "rotated-key"}])
            self.assertEqual(
                matched_profile("Model", first.identity).api_key, "rotated-key"
            )
            for change in ({"modelId": "engine-two"}, {"url": "http://127.0.0.1:9011"}):
                save_json(config, [{**profile, **change}])
                with self.assertRaisesRegex(ValueError, "模型配置与批次记录不一致"):
                    matched_profile("Model", first.identity)

    def test_resume_retries_a_failed_attempt_without_capture(self):
        case = Case.model_validate(
            {
                "id": "case",
                "title": "Case",
                "prompt": "Reply",
                "checks": [{"kind": "answer_contains", "value": "answer"}],
            }
        )
        with tempfile.TemporaryDirectory() as temp:
            batch = Path(temp)
            directory = batch / "attempts" / case.id
            directory.mkdir(parents=True)
            (batch / "results").mkdir()
            file = batch / "results" / "case.json"
            save_json(file, {"score": None, "reason": "runner_exit_1"})
            observed = Outcome({"answer": "answer", "timeline": []}, None)
            with (
                patch("eval.workflows.run.attempt") as attempt,
                patch("eval.workflows.run.collect", return_value=observed),
            ):
                run_case(case, batch, batch, {}, None, regrade=True)
                attempt.assert_not_awaited()
                run_case(case, batch, batch, {}, None, regrade=False)
                attempt.assert_awaited_once()
            self.assertEqual(json.loads(file.read_text())["score"], 1)

    def test_combined_report_fills_missing_score_and_keeps_scored_primary(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            main, extra = root / "main", root / "extra"
            for folder in (main, extra):
                (folder / "results").mkdir(parents=True)

            def emit(batch, id_, score):
                save_json(
                    batch / "results" / f"{id_}.json",
                    {
                        "id": id_,
                        "title": id_,
                        "score": score,
                        "passed": score is not None and score >= 0.75,
                        "checks": [],
                    },
                )

            emit(main, "first", 0.8)
            emit(main, "second", None)
            emit(extra, "first", 0.9)
            emit(extra, "second", 0.7)
            manifest = {
                "planned": ["first", "second"],
                "suite": {
                    "name": "sample",
                    "cases": [
                        {"id": "first", "title": "First"},
                        {"id": "second", "title": "Second"},
                    ],
                },
            }
            index, scored = write_report(main, manifest, [extra])
            self.assertEqual(scored, 2)
            csv = (index.parent / "scores.csv").read_text(encoding="utf-8-sig")
            self.assertIn("first,First,0.8,通过,main", csv)
            self.assertIn("second,Second,0.7,未通过,extra", csv)
            self.assertTrue((index.parent / "cases/second.html").is_file())


if __name__ == "__main__":
    unittest.main()
