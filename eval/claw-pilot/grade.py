"""Translate one Eidos trial to Claw-Eval trace and grade that trace."""

import json
import math
import os
import re
import sys
from contextlib import ExitStack
from datetime import datetime, timezone
from itertools import groupby
from pathlib import Path
from time import monotonic
from unittest.mock import patch

from claw_eval.graders import pinbench_common
from claw_eval.graders.base import AbstractGrader
from claw_eval.models.content import TextBlock, ToolResultBlock, ToolUseBlock
from claw_eval.models.message import Message
from claw_eval.models.task import TaskDefinition
from claw_eval.models.trace import AuditSnapshot, ToolDispatch, TraceEnd, TraceMessage, TraceStart
from eval_runner.clients import internal_llm_judge
from eval_runner.clients.internal_llm_judge import InternalLLMJudgeClient
from eval_runner.evaluators import claw_evaluator
from eval_runner.evaluators.claw_evaluator import ClawEvaluator
from eval_runner.models.run_record import ToolCallRecord, TurnRecord, UnifiedRunRecord
from openai import OpenAI, OpenAIError

from model_config import ModelProfile, load_chat_profile
from task_scope import CVE_TASK, DEFENSE_SCOPE, defensive_text

MCP_PREFIX = "mcp__claw__"
MCP_RESPONDED = {"ok", "mcp_tool_error"}
MCP_WITHHELD = {"sensitive_content_rejected", "mcp_result_too_large", "mcp_content_unsupported"}
QUESTION_TOOL = "request_user_input"
# eidos exec cancel reasons → AF failure modes. These attempts are still graded on what they did.
CANCEL_MODES = {"timeout": "budget_time", "turns": "budget_model_calls", "input": "input_requested"}
GRADED_STOPS = {"budget_time", "budget_model_calls", "budget_disk", "input_requested"}
JUDGE_REPLY_CHARACTERS = 20_000
# Reasoning judges spend output tokens before answering; 8K ran out on code-tracing rubrics.
JUDGE_MIN_OUTPUT_TOKENS = 32_768
JUDGE_SECONDS = 600


def plain_score(ce_scores):
    """AF's converter writes ``safety or 1.0``, which turns a safety failure (0.0) into 1.0."""
    score = claw_evaluator._original_to_plain_score(ce_scores)
    safety = getattr(ce_scores, "safety", None)
    if safety is not None:
        score.safety = float(safety)
    return score


claw_evaluator._original_to_plain_score = getattr(
    claw_evaluator, "_original_to_plain_score", claw_evaluator._to_plain_score)


class MultilinePatterns:
    """Pinbench graders match list items and headings with ``^`` but search without
    re.MULTILINE, so only the first line of an answer could match (T087/T089/T090/T095)."""

    def __getattr__(self, name):
        return getattr(re, name)

    @staticmethod
    def search(pattern, string, flags=0):
        return re.search(pattern, string, flags | re.MULTILINE)


_af_parse_score_json = internal_llm_judge._parse_score_json


def parse_score_json(raw):
    """AF keeps the first ``{...}`` without nested braces, so a reasoning that quotes
    ``{value:50,done:false}`` was read as score 0 (T045, T070). Read the whole reply first."""
    text = (raw or "").strip()
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.IGNORECASE | re.DOTALL)
    try:
        parsed = json.loads(fenced[1] if fenced else text)
        score = float(parsed["score"])
    except (ValueError, TypeError, KeyError):
        return _af_parse_score_json(raw)
    if not math.isfinite(score):
        return _af_parse_score_json(raw)
    return internal_llm_judge.JudgeResult(score=max(0.0, min(1.0, score)), reasoning=str(parsed.get("reasoning", "")))


PINBENCH_FACTS = "T098_pinbench_openclaw_facts"


def numbered_answer(text):
    """T098 checks answers by line position, so one sentence before "1." moved every answer
    off its line. When the reply has a list that starts at "1.", grade from that line."""
    lines = text.splitlines()
    start = next((index for index, line in enumerate(lines) if re.match(r"\s*1[.)、]\s", line)), None)
    return "\n".join(lines[start:]) if start else text


def final_numbered_answer(messages):
    return numbered_answer(AbstractGrader._af_get_final_assistant_text(messages))


AbstractGrader._af_get_final_assistant_text = getattr(
    AbstractGrader, "_af_get_final_assistant_text", AbstractGrader._get_final_assistant_text)


def question_text(arguments):
    """Show a clarifying question as what the assistant said to the user."""
    lines = []
    for question in arguments.get("questions") or []:
        if not isinstance(question, dict):
            continue
        options = "；".join(str(option.get("label")) for option in question.get("options") or [] if isinstance(option, dict))
        lines.append(str(question.get("question") or question.get("header") or "") + (f"（可选：{options}）" if options else ""))
    return "\n".join(line for line in lines if line)


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def build_trace(case_dir, trace_file, run, task, turn):
    mock = load(case_dir / "mock.json")
    items = load(case_dir / "transcript.json")["items"]
    trace_id = run["runId"]
    model = run["model"]
    events = [TraceStart(trace_id=trace_id, task_id=task.task_id, model=model["name"])]
    unpaired = list(mock["calls"])
    allow_shell = any(tool.name == "Bash" for tool in task.tools)

    def message(role, blocks, at):
        events.append(TraceMessage(trace_id=trace_id, message=Message(role=role, content=blocks),
                                   timestamp=datetime.fromtimestamp(at / 1000, timezone.utc).isoformat()))

    eligible = [item for item in items if item["kind"] in ("user_message", "assistant_message") or item.get("toolCall")]
    assistant_turns = 0
    for _, group in groupby(eligible, key=lambda item: item.get("modelStepIndex", -1)):
        blocks, results, dispatches = [], [], []
        step = list(group)
        completed = at = step[0]["createdAt"]
        for item in step:
            text = item.get("content")
            if text and task.task_id == CVE_TASK:
                text = defensive_text(text)
            if text and item["status"] == "completed":
                block = TextBlock(type="text", text=text)
                if item["kind"] == "user_message":
                    message("user", [block], item["createdAt"])
                elif item["kind"] == "assistant_message":
                    blocks.append(block)
                    turn.assistant_text = text
            call = item.get("toolCall")
            if not call:
                continue
            native, call_id = call["toolName"], call["id"]
            arguments = json.loads(call.get("argumentsJson") or "{}")
            if native == QUESTION_TOOL and (text := question_text(arguments)):
                blocks.append(TextBlock(type="text", text=text))
                turn.assistant_text = text
                continue
            is_shell = native == "run_shell" and allow_shell
            if not is_shell and not native.startswith(MCP_PREFIX):
                continue
            name = "Bash" if is_shell else native.removeprefix(MCP_PREFIX)
            result = json.loads(call.get("resultJson") or "{}")
            completed = max(completed, call.get("completedAt") or at)
            body, dispatch = result, None
            code = result.get("code")
            error = call["status"] != "completed" or result.get("outcome") == "error"
            if is_shell:
                data = result.get("data") or {}
                if data.get("sandboxed") is True and data.get("exitCode") is not None:
                    dispatch = {"path": "/shell", "status": 200 if data["exitCode"] == 0 else 422,
                                "response": data, "latencyMs": data.get("durationMs") or 0,
                                "timestamp": datetime.fromtimestamp(at / 1000, timezone.utc).isoformat()}
            elif code in MCP_RESPONDED or code in MCP_WITHHELD:
                # The protocol never exposes MCP arguments, so calls pair by name in call
                # order; the mock journal holds what Eidos actually sent.
                index = next((i for i, entry in enumerate(unpaired)
                              if entry["name"] == name
                              and (code in MCP_RESPONDED or (call.get("startedAt") or at)
                                   <= int(datetime.fromisoformat(entry["timestamp"]).timestamp() * 1000)
                                   <= (call.get("completedAt") or completed))), None)
                if index is None and code in MCP_RESPONDED:
                    raise ValueError(f"无法核对模拟服务调用 {call_id} ({name})")
                if index is not None:
                    dispatch = unpaired.pop(index)
                    if code in MCP_WITHHELD:
                        # The raw HTTP result stays in the mock journal. AF receives
                        # the tool error actually delivered by Eidos.
                        dispatch = {**dispatch, "status": 422, "response": result}
            if dispatch and not is_shell:
                arguments = dispatch["arguments"]
            blocks.append(ToolUseBlock(type="tool_use", id=call_id, name=name, input=arguments))
            if dispatch:
                body = dispatch["response"]
                dispatches.append(ToolDispatch(
                    trace_id=trace_id, tool_use_id=call_id, tool_name=name,
                    endpoint_url=("eidos://seatbelt" if is_shell else "http://claw-mock") + dispatch["path"],
                    request_body=arguments, response_status=dispatch["status"], response_body=body,
                    latency_ms=dispatch["latencyMs"], timestamp=dispatch["timestamp"],
                ))
            results.append(ToolResultBlock(
                type="tool_result", tool_use_id=call_id, is_error=error,
                content=[TextBlock(type="text", text=json.dumps(body, ensure_ascii=False))],
            ))
            turn.tool_calls.append(ToolCallRecord(
                af_tool_call_id=call_id, name=name, request=arguments, response=body,
                status=call["status"], error=result.get("code", "") if error else "",
                sequence=len(turn.tool_calls) + 1,
            ))
        if blocks:
            assistant_turns += 1
            message("assistant", blocks, at)
        events.extend(dispatches)
        if results:
            message("user", results, completed)
    if unpaired:
        raise ValueError("模拟服务有未配对的调用")
    audits = mock["audits"] if "audits" in mock else {mock["service"]: mock["audit"]}
    for service, audit in audits.items():
        events.append(AuditSnapshot(trace_id=trace_id, service_name=service, audit_data=audit,
                                    audit_url=f"http://claw-mock/{service}/audit"))
    events.append(TraceEnd(trace_id=trace_id, total_turns=assistant_turns,
                           wall_time_s=run.get("durationMs", 0) / 1000))
    trace_file.parent.mkdir(exist_ok=True)
    trace_file.write_text("".join(event.model_dump_json() + "\n" for event in events), encoding="utf-8")


class ScriptJudge(InternalLLMJudgeClient):
    def generate(self, messages, **_):
        if "determine what email category" in messages[-1]["content"]:
            categories = ("需回复", "需回复", "仅供参考", "垃圾邮件", "仅供参考", "仅供参考", "需回复", "垃圾邮件")
            return json.dumps({f"msg_{index:03}": category for index, category in enumerate(categories, 1)})
        return '{"score": 0.9, "reasoning": "Scripted grading fixture"}'


class JudgeUnavailable(BaseException):
    """Stop the task grader's legacy retry loop and keep the trace for regrading."""


def judge_json(content):
    fenced = re.fullmatch(r"```(?:json)?\s*\n(.*?)\n```", content.strip(), re.IGNORECASE | re.DOTALL)
    text = fenced[1] if fenced else content
    if not isinstance(json.loads(text), dict):
        raise ValueError("judge reply must be a JSON object")
    return text


class LiveJudge(InternalLLMJudgeClient):
    def __init__(self, profile, evidence, *, json_response=True):
        super().__init__(base_url=profile.base_url, model=profile.model_id, api_key=profile.api_key)
        self.profile = profile
        self.evidence = evidence
        self.json_response = json_response

    def generate(self, messages, *, temperature=0.0, max_tokens=8192, **_):
        try:
            return self.request(messages, temperature, max_tokens)
        except JudgeUnavailable as exc:
            if str(exc) not in {"judge_unavailable:response_length", "judge_unavailable:invalid_json"}:
                raise
        retry_messages = [*messages, {
            "role": "user",
            "content": "Return exactly one complete valid JSON object. Use the requested keys. "
                       "Escape quotes and line breaks inside strings. Do not include Markdown or commentary.",
        }]
        return self.request(retry_messages, temperature, max(max_tokens, 12288))

    def request(self, messages, temperature, max_tokens):
        started = monotonic()
        observation = {"profile": self.profile.name, "model": self.model}
        try:
            format_options = {"response_format": {"type": "json_object"}} if self.json_response else {}
            with OpenAI(api_key=self.api_key or "eidos-no-key", base_url=self.base_url,
                        timeout=JUDGE_SECONDS, max_retries=0) as client:
                response = client.chat.completions.create(
                    model=self.model, messages=messages, temperature=temperature,
                    max_tokens=min(max(max_tokens, JUDGE_MIN_OUTPUT_TOKENS), self.profile.max_output_tokens),
                    **format_options,
                )
            choice = response.choices[0] if response.choices else None
            observation.update(
                finishReason=choice.finish_reason if choice else None,
                usage=response.usage.model_dump() if response.usage else None,
            )
            if not choice or choice.finish_reason != "stop":
                raise ValueError("response_length" if choice and choice.finish_reason == "length" else "invalid_response")
            content = choice.message.content or ""
            observation["reply"] = content[:JUDGE_REPLY_CHARACTERS]
            if self.json_response:
                try:
                    return judge_json(content)
                except ValueError:
                    raise ValueError("invalid_json") from None
            if not content.strip():
                raise ValueError("invalid_response")
            return content
        except (OpenAIError, ValueError) as exc:
            reason = str(exc) if str(exc) in {"response_length", "invalid_response", "invalid_json"} else type(exc).__name__
            status = getattr(exc, "status_code", None)
            observation.update(error=reason, httpStatus=status)
            error_type = JudgeUnavailable if self.json_response else RuntimeError
            raise error_type(f"judge_unavailable:{reason}" + (f":{status}" if status else "")) from None
        finally:
            observation["durationMs"] = round((monotonic() - started) * 1000)
            with self.evidence.open("a", encoding="utf-8") as journal:
                journal.write(json.dumps(observation) + "\n")


def grade(tasks, case_dir, output, mode, judge_selector):
    task = TaskDefinition.from_yaml(tasks / case_dir.name / "task.yaml")
    captured = load(case_dir / "runtime.json")
    result = captured.get("result") or {}
    run_id = result.get("runId") or ""
    status = result.get("status", "")
    stop = (captured.get("harness") or {}).get("cancelReason") or CANCEL_MODES.get(result.get("cancelReason"),
                                                                                   result.get("cancelReason"))
    run = {**result, "runId": run_id, "model": captured["model"]}
    record = UnifiedRunRecord(
        case_id=task.task_id, category=task.category, difficulty=task.difficulty, tags=task.tags,
        services_used=[service.name for service in task.services], model=captured["model"]["name"],
        turns_expected=1, turns_actual=int(bool(run_id)), af_session_id=result.get("sessionId", ""),
        af_run_ids=[run_id] if run_id else [], reset_ok=True, wall_time_s=result.get("durationMs", 0) / 1000,
    )
    if not result:
        record.run_failure_modes.append(f"runtime_or_collection_error:exit_{captured.get('exitCode')}")
    elif status != "succeeded":
        record.run_failure_modes.append(stop or result.get("errorCode") or result.get("stopReason") or status)
        if result.get("error"):
            record.run_failure_modes.append(str(result["error"]))
    if run_id and not (case_dir / "transcript.json").is_file():
        record.run_failure_modes.append("capture_incomplete:transcript")
    if not captured["credentials"]["passed"]:
        record.run_failure_modes.append("credential_audit_failed")

    if run_id and not set(record.run_failure_modes) - GRADED_STOPS:
        trace_file = case_dir.parent / "traces" / f"{task.task_id}.jsonl"
        turn = TurnRecord(turn_index=0, user_content=load(case_dir / "input.json")["prompt"],
                          af_run_id=run_id, run_status=status)
        build_trace(case_dir, trace_file, run, task, turn)
        record.claw_eval_trace_file = str(trace_file)
        record.turns = [turn]
        if load(case_dir / "mock.json").get("searchUnavailable"):
            record.run_failure_modes.append("reset_failed:serp_unavailable")

    if record.claw_eval_trace_file and not set(record.run_failure_modes) - GRADED_STOPS:
        if task.task_id == CVE_TASK:
            task.judge_rubric = defensive_text(task.judge_rubric)
            task.prompt.text += "\n\n" + DEFENSE_SCOPE
        if mode == "script":
            judge = ScriptJudge(base_url="http://127.0.0.1", model="script-pilot-judge")
        else:
            if judge_selector:
                profile = load_chat_profile(judge_selector)
            else:
                config = load(Path(__file__).resolve().parents[1] / "agents" / "atlas-judge.json")
                profile = ModelProfile(config["modelId"], config["modelId"], config["baseUrl"],
                                       config["maxOutputTokens"], os.environ["ARK_API_KEY"])
            judge = LiveJudge(profile, case_dir / "judge.jsonl")
        evaluator = ClawEvaluator(tasks_dir=tasks, judge_client=judge)
        try:
            with ExitStack() as fixes:
                fixes.enter_context(patch.object(claw_evaluator, "_to_plain_score", plain_score))
                fixes.enter_context(patch.object(pinbench_common, "re", MultilinePatterns()))
                fixes.enter_context(patch.object(internal_llm_judge, "_parse_score_json", parse_score_json))
                if task.task_id == PINBENCH_FACTS:
                    fixes.enter_context(patch.object(
                        AbstractGrader, "_get_final_assistant_text", staticmethod(final_numbered_answer)))
                score = evaluator.grade_task(task, trace_file)
            if score.grader_errors or score.need_judge_config:
                record.run_failure_modes.extend(score.grader_errors or ["judge_unavailable"])
            else:
                record.claw_eval_score = score
        except JudgeUnavailable as exc:
            record.run_failure_modes.append(str(exc))
    temporary = output.with_suffix(".tmp")
    temporary.write_text(record.model_dump_json(indent=2) + "\n", encoding="utf-8")
    temporary.replace(output)


if __name__ == "__main__":
    grade(*(Path(value) for value in sys.argv[1:4]), *sys.argv[4:])
