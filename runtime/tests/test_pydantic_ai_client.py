from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

import httpx2 as httpx
from openai import AsyncOpenAI
from pydantic_ai import ModelRequest as PAIModelRequest
from pydantic_ai.messages import (
    ModelResponse as PAIModelResponse,
    TextPart,
    ThinkingPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import DeltaThinkingPart, DeltaToolCall, FunctionModel
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.deepseek import DeepSeekProvider
from pydantic_ai.providers.moonshotai import MoonshotAIProvider
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.usage import RequestUsage
from pydantic_ai.exceptions import (
    IncompleteToolCall,
    ModelAPIError,
    ModelHTTPError,
    UnexpectedModelBehavior,
)


RUNTIME_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(RUNTIME_ROOT))

from eidos_runtime.model.client import (  # noqa: E402
    AssistantMessagePhase,
    ModelRequestError,
    FunctionToolDefinition,
)
from eidos_runtime.model.config import MODEL_CATALOG, ModelProfileSpec  # noqa: E402
from eidos_runtime.model.prompts import (  # noqa: E402
    BASE_AGENT_INSTRUCTIONS,
    RUNTIME_POLICY_INSTRUCTIONS,
    SYSTEM_SAFETY_INSTRUCTIONS,
    TITLE_PROMPT,
    title_instructions,
)
from eidos_runtime.model.pydantic_ai_client import (  # noqa: E402
    PydanticAIModelClient,
    encode_context,
    map_model_error,
    map_model_response,
)
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel  # noqa: E402


TEST_INSTRUCTIONS = "Resolved instructions for this model request."


class PydanticAIModelClientTests(unittest.TestCase):
    def test_required_structured_output_uses_sdk_tool_choice_and_rejects_unknown_port(self) -> None:
        choices = []
        async def stream(_messages, info):
            choices.append(info.model_settings["tool_choice"])
            yield {0: DeltaToolCall(name="submit_summary", json_args='{"ok":true}')}
        client = self.client(stream)
        definition = FunctionToolDefinition(name="submit_summary", description="Output only", parameters_json_schema={"type": "object"})
        response = client.complete((), threading.Event(), lambda _: None, instructions=TEST_INSTRUCTIONS,
                                   tool_definitions=(definition,), required_tool=definition.name)
        self.assertEqual(choices, [["submit_summary"]])
        self.assertEqual(response.tool_calls[0].name, "submit_summary")
        with self.assertRaisesRegex(ValueError, "model_output_tool_invalid"):
            client.complete((), threading.Event(), lambda _: None, instructions=TEST_INSTRUCTIONS, required_tool="unknown")

    def test_per_request_output_limit_does_not_change_following_requests(self) -> None:
        limits = []

        async def stream(_messages, info):
            limits.append(info.model_settings["max_tokens"])
            yield "ok"

        client = self.client(stream)
        for limit in (128, None):
            client.complete(({"type": "user", "content": "bounded request"},), threading.Event(), lambda _: None,
                            instructions=TEST_INSTRUCTIONS, max_output_tokens=limit)
        self.assertEqual(limits, [128, 512])
        with self.assertRaisesRegex(ValueError, "model_output_limit_invalid"):
            client.complete((), threading.Event(), lambda _: None, instructions=TEST_INSTRUCTIONS, max_output_tokens=513)

    def client(self, stream_function) -> PydanticAIModelClient:
        model = FunctionModel(stream_function=stream_function, model_name="fixture")
        kernel = RuntimeAsyncKernel()
        kernel.start()
        self.addCleanup(kernel.close)
        client = PydanticAIModelClient(
            model,
            ModelProfileSpec(
                provider_id="function",
                model_id="fixture",
                context_window_tokens=4_096,
                max_output_tokens=512,
                request_timeout_seconds=5.0,
            ),
            async_kernel=kernel,
        )
        self.addCleanup(client.close)
        return client

    def test_forwards_streamed_thinking_to_the_live_sink_without_changing_the_response(self) -> None:
        from eidos_runtime.model.reasoning_summary import reasoning_summary_sink

        async def stream(_messages, _info):
            yield {0: DeltaThinkingPart(content="先看目录。")}
            yield {0: DeltaThinkingPart(content="再比较两个技能")}
            yield "Hello"

        seen: list[tuple[str, str, bool, bool]] = []
        with reasoning_summary_sink(lambda *args: seen.append(args)):
            response = self.client(stream).complete(
                ({"type": "user", "content": "hi"},), threading.Event(), lambda _: None,
                instructions=TEST_INSTRUCTIONS,
            )

        self.assertEqual(response.text, "Hello")
        self.assertEqual(len({part_id for part_id, *_ in seen}), 1)
        self.assertEqual(seen[-1][1:], ("先看目录。再比较两个技能", True, True))
        self.assertTrue(all(raw for *_, raw in seen))

    def test_streams_multiple_text_deltas_and_ignores_thinking(self) -> None:
        async def stream(_messages, _info):
            yield {0: DeltaThinkingPart(content="private")}
            yield {0: DeltaThinkingPart(content=" reasoning")}
            yield "Hel"
            yield "lo"

        deltas: list[str] = []
        response = self.client(stream).complete(
            ({"type": "user", "content": "hi"},),
            threading.Event(),
            deltas.append,
            instructions=TEST_INSTRUCTIONS,
        )

        self.assertEqual(deltas, ["Hel", "lo"])
        self.assertEqual(response.text, "Hello")
        self.assertNotIn("private", response.text)
        self.assertEqual(response.resolved_model_name, "fixture")

    def test_stream_callbacks_are_serialized_off_the_kernel_event_loop(self) -> None:
        event_loop_thread_ids: list[int] = []
        callback_thread_ids: list[int] = []
        callback_deltas: list[str] = []
        active_callbacks = 0
        maximum_active_callbacks = 0
        callback_lock = threading.Lock()

        async def stream(_messages, _info):
            event_loop_thread_ids.append(threading.get_ident())
            yield "one"
            yield "two"

        def on_delta(delta: str) -> None:
            nonlocal active_callbacks, maximum_active_callbacks
            with callback_lock:
                active_callbacks += 1
                maximum_active_callbacks = max(maximum_active_callbacks, active_callbacks)
                callback_thread_ids.append(threading.get_ident())
                callback_deltas.append(delta)
            try:
                self.assertIn(delta, {"one", "two"})
            finally:
                with callback_lock:
                    active_callbacks -= 1

        response = self.client(stream).complete(
            (),
            threading.Event(),
            on_delta,
            instructions=TEST_INSTRUCTIONS,
        )

        self.assertEqual(response.text, "onetwo")
        self.assertEqual(callback_deltas, ["one", "two"])
        self.assertEqual(maximum_active_callbacks, 1)
        self.assertEqual(len(callback_thread_ids), 2)
        self.assertTrue(all(
            callback_thread_id != event_loop_thread_ids[0]
            for callback_thread_id in callback_thread_ids
        ))

    def test_cancel_waits_for_the_in_flight_stream_callback(self) -> None:
        callback_entered = threading.Event()
        release_callback = threading.Event()
        cancel = threading.Event()
        errors: list[BaseException] = []

        async def stream(_messages, _info):
            yield "first"

        def on_delta(_delta: str) -> None:
            callback_entered.set()
            release_callback.wait(timeout=1.0)

        client = self.client(stream)

        def complete() -> None:
            try:
                client.complete(
                    (), cancel, on_delta, instructions=TEST_INSTRUCTIONS
                )
            except BaseException as error:
                errors.append(error)

        worker = threading.Thread(target=complete)
        worker.start()
        self.assertTrue(callback_entered.wait(timeout=1.0))
        cancel.set()
        self.assertTrue(worker.is_alive())
        release_callback.set()
        worker.join(timeout=1.0)

        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], ModelRequestError)
        self.assertEqual(errors[0].failure.code, "sampling_canceled")

    def test_stream_callback_error_maps_to_the_existing_model_error_path(self) -> None:
        async def stream(_messages, _info):
            yield "first"

        def fail_callback(_delta: str) -> None:
            raise ValueError("writer failed")

        with self.assertRaises(ModelRequestError) as raised:
            self.client(stream).complete(
                (),
                threading.Event(),
                fail_callback,
                instructions=TEST_INSTRUCTIONS,
            )

        self.assertEqual(raised.exception.failure.code, "protocol_error")

    def test_profile_capabilities_come_from_resolved_model_profile(self) -> None:
        profile = self.client(_one_chunk).profile_snapshot

        self.assertTrue(profile.supports_tools)
        self.assertTrue(profile.supports_json_schema_output)
        self.assertFalse(profile.supports_reasoning)

    def test_reassembles_fragmented_and_multiple_tool_calls(self) -> None:
        async def stream(_messages, _info):
            yield {0: DeltaToolCall(name="read_file", json_args='{"path":')}
            yield {0: DeltaToolCall(json_args='"a.txt"}', tool_call_id="call-1")}
            yield {1: DeltaToolCall(
                name="list_files", json_args='{"path":"."}', tool_call_id="call-2"
            )}

        response = self.client(stream).complete(
            (),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
        )

        self.assertEqual(
            [(call.provider_call_id, call.name, call.arguments) for call in response.tool_calls],
            [
                ("call-1", "read_file", {"path": "a.txt"}),
                ("call-2", "list_files", {"path": "."}),
            ],
        )

    def test_missing_tool_call_id_uses_pydantic_generated_stable_id(self) -> None:
        async def stream(_messages, _info):
            yield {0: DeltaToolCall(name="read_file", json_args='{"path":"a.txt"}')}

        response = self.client(stream).complete(
            (),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
        )

        self.assertTrue(response.tool_calls[0].provider_call_id.startswith("pyd_ai_"))

    def test_invalid_tool_arguments_map_to_protocol_error(self) -> None:
        async def stream(_messages, _info):
            yield {0: DeltaToolCall(name="read_file", json_args='["not-object"]')}

        with self.assertRaises(ModelRequestError) as raised:
            self.client(stream).complete(
                (),
                threading.Event(),
                lambda _delta: None,
                instructions=TEST_INSTRUCTIONS,
            )
        self.assertEqual(raised.exception.failure.code, "protocol_error")
        self.assertFalse(raised.exception.failure.retryable)

    def test_response_mapping_keeps_specific_invalid_argument_reason(self) -> None:
        with self.assertRaises(ModelRequestError) as raised:
            map_model_response(PAIModelResponse(parts=[ToolCallPart(
                tool_name="read_file", args='["not-object"]', tool_call_id="bad-call",
            )]))
        self.assertEqual(raised.exception.failure.code, "protocol_error")
        self.assertEqual(raised.exception.failure.reason, "invalid_tool_arguments")

    def test_incomplete_response_preserves_cause_and_usage_without_tool_calls(self) -> None:
        for finish_reason, state in (
            ("length", "complete"), ("content_filter", "complete"),
            ("error", "complete"), ("stop", "interrupted"),
        ):
            with self.subTest(finish_reason=finish_reason, state=state):
                response = map_model_response(PAIModelResponse(
                    parts=[
                        TextPart("Writing the script"),
                        ToolCallPart("apply_patch", {"patch": "valid earlier call"}, "call-1"),
                        ToolCallPart("apply_patch", '{"patch":"unfinished', "call-2"),
                    ],
                    usage=RequestUsage(output_tokens=16000, details={"reasoning_tokens": 11481}),
                    provider_name="fixture-provider", provider_response_id="response-1",
                    finish_reason=finish_reason, state=state,
                ))
                self.assertEqual(response.finish_reason, finish_reason)
                self.assertEqual(response.response_state, state)
                self.assertEqual(response.usage.output_tokens, 16000)
                self.assertEqual(response.usage.details["reasoning_tokens"], 11481)
                self.assertEqual(response.provider_response_id, "response-1")
                self.assertEqual(response.tool_calls, ())
                self.assertEqual(response.text, "Writing the script")

    def test_length_repair_describes_truncation_instead_of_invalid_arguments(self) -> None:
        messages = encode_context(({"type": "protocol_error", "code": "length"},))
        feedback = messages[0].parts[0].content
        self.assertIn("output token limit", feedback)
        self.assertIn("shorter, complete response", feedback)
        self.assertIn("No tool calls", feedback)
        self.assertNotIn("invalid", feedback)

    def test_empty_response_repair_does_not_ask_for_a_tool_correction(self) -> None:
        messages = encode_context(({"type": "protocol_error", "code": "empty_response"},))
        feedback = messages[0].parts[0].content
        self.assertIn("no text and no tool call", feedback)
        self.assertNotIn("Correct the reported field", feedback)
        self.assertNotIn("invalid", feedback)

    def test_undeclared_tool_repair_says_the_tool_is_unavailable(self) -> None:
        messages = encode_context(({
            "type": "protocol_error", "code": "invalid_tool_call",
            "toolName": "mcp__browser__browser_navigate", "toolDeclared": False,
        },))
        feedback = messages[0].parts[0].content
        self.assertIn('"mcp__browser__browser_navigate" is not available in this Run', feedback)
        self.assertIn("installed or enabled", feedback)
        self.assertNotIn("do not repeat the same invalid arguments", feedback)

        declared = encode_context(({
            "type": "protocol_error", "code": "invalid_tool_call",
            "toolName": "read_file", "toolDeclared": True,
        },))[0].parts[0].content
        self.assertIn("Correct the reported field", declared)
        self.assertNotIn("is not available", declared)

    def test_encode_context_only_encodes_messages_without_instructions(self) -> None:
        messages = encode_context((
            {"type": "user", "content": "你好"},
            {"type": "assistant", "content": ""},
            {
                "type": "tool_call", "callId": "call-1", "name": "read_file",
                "arguments": '{"path":"README.md"}',
            },
            {
                "type": "tool_result", "callId": "call-1", "name": "read_file",
                "result": '{"outcome":"success"}',
            },
            {"type": "protocol_error", "code": "invalid_tool_call"},
            {"type": "finalization", "stopReason": "repeated_tool_call"},
        ))

        self.assertIsInstance(messages[0], PAIModelRequest)
        self.assertTrue(all(
            message.instructions is None
            for message in messages
            if isinstance(message, PAIModelRequest)
        ))
        self.assertIsInstance(messages[0].parts[0], UserPromptPart)
        self.assertIsInstance(messages[2], PAIModelResponse)
        self.assertIsInstance(messages[2].parts[0], ToolCallPart)
        self.assertIsInstance(messages[3].parts[0], ToolReturnPart)
        self.assertIsInstance(messages[4].parts[0], UserPromptPart)
        self.assertEqual(len(messages), 5)
        feedback = messages[4].parts[0].content
        self.assertTrue(feedback.startswith("<system-reminder>\nYour previous response was invalid"))
        self.assertIn('"stopReason":"repeated_tool_call"', feedback)
        self.assertEqual(feedback.count("<system-reminder>"), 2)
        self.assertNotIn("manual strategy", feedback)

        custom_context = (
            {
                "type": "tool_call",
                "callId": "custom-1",
                "name": "apply_patch",
                "payloadKind": "custom",
                "input": "*** Begin Patch\n*** End Patch",
            },
            {
                "type": "tool_result",
                "callId": "custom-1",
                "name": "apply_patch",
                "payloadKind": "custom",
                "result": '{"outcome":"success","code":"ok"}',
            },
        )
        custom_messages = encode_context(custom_context)
        self.assertIsInstance(custom_messages[0], PAIModelResponse)
        self.assertIsInstance(custom_messages[0].parts[0], TextPart)
        self.assertIn("Historical custom tool call", custom_messages[0].parts[0].content)
        self.assertIn("*** Begin Patch", custom_messages[0].parts[0].content)
        self.assertNotIsInstance(custom_messages[0].parts[0], ToolCallPart)
        self.assertIsInstance(custom_messages[1], PAIModelRequest)
        self.assertIsInstance(custom_messages[1].parts[0], UserPromptPart)
        self.assertIn("Historical custom tool result", custom_messages[1].parts[0].content)
        self.assertIn('"outcome":"success"', custom_messages[1].parts[0].content)

        captured: dict[str, object] = {}

        async def stream(messages, info):
            captured["messages"] = messages
            captured["tools"] = info.function_tools
            yield "sent"

        response = self.client(stream).complete(
            custom_context,
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
            tool_definitions=(FunctionToolDefinition(
                name="apply_patch",
                description="Apply a structured patch.",
                parameters_json_schema={"type": "object"},
            ),),
        )
        self.assertEqual(response.text, "sent")
        self.assertEqual(
            [tool.name for tool in captured["tools"]],  # type: ignore[index]
            ["apply_patch"],
        )

        with self.assertRaisesRegex(ValueError, "unsupported model context item type"):
            encode_context(({
                "type": "developer",
                "content": "must use a declared instruction layer",
            },))

    def test_encode_context_explains_safe_protocol_validation_details(self) -> None:
        messages = encode_context(({
            "type": "protocol_error",
            "code": "TOOL_ARGUMENT_CONTRACT_VIOLATION",
            "toolName": "read_file",
            "validationPath": "path",
            "validationCode": "invalid_relative_path",
        },))

        content = messages[0].parts[0].content
        self.assertIn("read_file", content)
        self.assertIn("path", content)
        self.assertIn("invalid_relative_path", content)
        self.assertIn("before execution", content)
        self.assertIn("workspace-relative paths or authorized absolute paths", content)
        self.assertNotIn("accept workspace-relative paths only", content)
        self.assertIn("Active Skill", content)
        self.assertIn("skill_read_resource", content)
        self.assertIn("qualifiedId", content)
        self.assertIn("resourcePath", content)

    def test_skill_resource_metadata_and_actionable_errors_reach_native_tool_results(self) -> None:
        results = (
            ("skill_read", "success", {
                "skillRoot": "/skills/pdf", "resourcesTruncated": False,
                "resources": [{"resourcePath": "references/api.md", "sizeBytes": 20, "type": "text"}],
            }),
            ("skill_read_resource", "error", {
                "resourcePath": "references/ap.md", "candidates": ["references/api.md"],
                "absolutePath": "/skills/pdf/assets/template.pdf",
            }),
            ("skill_read_resource", "success", {
                "resourceType": "directory", "resourcePath": "references",
                "resources": [{"resourcePath": "references/api.md", "sizeBytes": 20, "type": "text"}],
            }),
        )
        context = []
        for index, (name, outcome, data) in enumerate(results):
            arguments = {"qualifiedId": "user:pdf"}
            if name == "skill_read_resource":
                arguments["resourcePath"] = data["resourcePath"]
            context.extend((
                {"type": "tool_call", "callId": f"skill-{index}", "name": name, "arguments": json.dumps(arguments)},
                {"type": "tool_result", "callId": f"skill-{index}", "name": name,
                 "result": json.dumps({"outcome": outcome, "data": data})},
            ))
        messages = encode_context(tuple(context))
        returned = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
        self.assertEqual(len(returned), 3)
        for part, (_name, outcome, data) in zip(returned, results, strict=True):
            content = json.loads(part.content)
            self.assertEqual(content["outcome"], outcome)
            self.assertEqual(content["data"], data)

    def test_complete_attaches_instructions_only_to_first_model_request(self) -> None:
        captured: dict[str, object] = {}

        async def stream(messages, info):
            captured["messages"] = messages
            captured["tools"] = info.function_tools
            captured["instructions"] = info.instructions
            yield "done"

        definition = FunctionToolDefinition(
            name="read_file",
            description="Read a file.",
            parameters_json_schema={
                "type": "object", "properties": {}, "additionalProperties": False,
            },
        )
        self.client(stream).complete(
            (
                {"type": "user", "content": "first user message"},
                {"type": "assistant", "content": "assistant response"},
                {"type": "user", "content": "current user message"},
            ),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
            tool_definitions=(definition,),
        )
        requests = [
            message
            for message in captured["messages"]
            if isinstance(message, PAIModelRequest)
        ]

        self.assertEqual(captured["tools"][0].name, "read_file")
        self.assertEqual(captured["instructions"], TEST_INSTRUCTIONS)
        self.assertEqual(
            [request.instructions for request in requests],
            [TEST_INSTRUCTIONS, None],
        )
        self.assertEqual(
            [request.parts[0].content for request in requests],
            ["first user message", "current user message"],
        )

    def test_empty_context_sends_one_instruction_only_request(self) -> None:
        captured: dict[str, object] = {}

        async def stream(messages, info):
            captured["messages"] = messages
            captured["instructions"] = info.instructions
            yield "done"

        response = self.client(stream).complete(
            (),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
            allow_tools=False,
        )
        messages = captured["messages"]

        self.assertEqual(response.text, "done")
        self.assertEqual(captured["instructions"], TEST_INSTRUCTIONS)
        self.assertEqual(len(messages), 1)
        self.assertIsInstance(messages[0], PAIModelRequest)
        self.assertEqual(messages[0].parts, [])
        self.assertEqual(messages[0].instructions, TEST_INSTRUCTIONS)

    def test_title_generation_uses_isolated_title_instructions(self) -> None:
        captured: dict[str, object] = {}
        user_input = "看一下 mcp 工具有什么\n参数示例: {\"query\": \"mcp\"}"

        async def stream(messages, info):
            captured["messages"] = messages
            captured["instructions"] = info.instructions
            captured["tools"] = info.function_tools
            yield "查看可用的 MCP 工具"

        title = self.client(stream).generate_title(user_input, threading.Event())
        messages = captured["messages"]

        self.assertEqual(title, "查看可用的 MCP 工具")
        self.assertEqual(captured["instructions"], title_instructions())
        self.assertEqual(captured["tools"], [])
        self.assertEqual(len(messages), 1)
        self.assertIsInstance(messages[0], PAIModelRequest)
        self.assertEqual(messages[0].instructions, title_instructions())
        self.assertEqual(
            messages[0].parts[0].content,
            TITLE_PROMPT.format(task=user_input),
        )
        self.assertNotEqual(messages[0].instructions, SYSTEM_SAFETY_INSTRUCTIONS)
        self.assertNotEqual(messages[0].instructions, BASE_AGENT_INSTRUCTIONS)
        self.assertNotEqual(messages[0].instructions, RUNTIME_POLICY_INSTRUCTIONS)

    def test_maps_usage_finish_provider_response_id_and_state(self) -> None:
        response = map_model_response(PAIModelResponse(
            parts=[TextPart("done"), ThinkingPart("private")],
            usage=RequestUsage(
                input_tokens=10,
                output_tokens=4,
                cache_read_tokens=2,
                cache_write_tokens=1,
                details={"reasoning_tokens": 3},
            ),
            model_name="resolved",
            provider_name="fixture-provider",
            provider_response_id="response-1",
            finish_reason="length",
            state="complete",
        ))
        self.assertEqual(response.text, "done")
        self.assertEqual(response.usage.input_tokens, 10)
        self.assertEqual(response.finish_reason, "length")
        self.assertEqual(response.provider_name, "fixture-provider")
        self.assertEqual(response.provider_response_id, "response-1")
        self.assertEqual(response.response_state, "complete")

    def test_maps_chat_completion_text_to_structured_message_phase(self) -> None:
        final_response = map_model_response(PAIModelResponse(
            parts=[TextPart("done")],
            provider_name="fixture-provider",
            finish_reason="stop",
        ))
        marker_response = map_model_response(PAIModelResponse(
            parts=[TextPart("done\n<!-- eidos-final-response -->")],
            provider_name="fixture-provider",
            finish_reason="stop",
        ))
        commentary_response = map_model_response(PAIModelResponse(
            parts=[
                TextPart("I will inspect the file now."),
                ToolCallPart("read_file", {"path": "sample.py"}, "call-1"),
            ],
            provider_name="fixture-provider",
            finish_reason="tool_call",
        ))
        incomplete_responses = [
            map_model_response(PAIModelResponse(
                parts=[TextPart("truncated")],
                provider_name="fixture-provider",
                finish_reason=finish_reason,
            ))
            for finish_reason in ("length", "content_filter", "provider_stop_unknown")
        ]

        self.assertEqual(final_response.text, "done")
        self.assertIs(final_response.phase, AssistantMessagePhase.UNKNOWN)
        self.assertIs(marker_response.phase, AssistantMessagePhase.UNKNOWN)
        self.assertEqual(marker_response.text, "done\n<!-- eidos-final-response -->")
        self.assertIs(
            commentary_response.phase,
            AssistantMessagePhase.COMMENTARY,
        )
        self.assertTrue(all(
            response.phase is AssistantMessagePhase.UNKNOWN
            for response in incomplete_responses
        ))

    def test_error_mapping_is_stable_and_drops_raw_bodies(self) -> None:
        expected = {
            400: ("invalid_request", False),
            401: ("authentication_failed", False),
            403: ("authentication_failed", False),
            408: ("provider_unavailable", True),
            413: ("context_exceeded", False),
            422: ("invalid_request", False),
            425: ("provider_unavailable", True),
            429: ("rate_limited", True),
            500: ("provider_unavailable", True),
            502: ("provider_unavailable", True),
            503: ("provider_unavailable", True),
            504: ("provider_unavailable", True),
        }
        for status, value in expected.items():
            with self.subTest(status=status):
                failure = map_model_error(ModelHTTPError(
                    status, "fixture", {"secret": "do not persist"}
                ))
                self.assertEqual((failure.code, failure.retryable), value)
                self.assertNotIn("secret", failure.model_dump_json())

        self.assertEqual(
            map_model_error(httpx.ReadTimeout("timeout")).code,
            "provider_timeout",
        )
        self.assertEqual(
            map_model_error(httpx.NetworkError("network")).code,
            "provider_unavailable",
        )
        self.assertEqual(
            map_model_error(UnexpectedModelBehavior("malformed")).code,
            "protocol_error",
        )
        incomplete = map_model_error(IncompleteToolCall("partial", "raw-secret"))
        self.assertEqual(incomplete.code, "protocol_error")
        self.assertNotIn("raw-secret", incomplete.model_dump_json())

    def test_provider_rejection_logs_only_fixed_diagnostics(self) -> None:
        cases = (
            (
                "insufficient tool messages following tool_calls message; "
                "private-body-marker",
                "incomplete_tool_results",
                "invalid_request",
            ),
            (
                "tool_call_id was not found; private-body-marker",
                "unexpected_tool_result",
                "invalid_request",
            ),
            (
                "reasoning_content is required; private-body-marker",
                "missing_reasoning_content",
                "invalid_request",
            ),
            (
                "invalid schema for function tool; private-body-marker",
                "invalid_tool_schema",
                "invalid_request",
            ),
            (
                "maximum context length exceeded; private-body-marker",
                "context_exceeded",
                "context_exceeded",
            ),
            (
                "opaque rejection details; private-body-marker",
                "provider_request_rejected",
                "invalid_request",
            ),
        )
        for message, expected_reason, expected_code in cases:
            with self.subTest(reason=expected_reason):
                error = ModelHTTPError(
                    400,
                    "deepseek-flash",
                    {"error": {"message": message}},
                    headers={"X-Request-Id": "request_123"},
                )
                with self.assertLogs(
                    "eidos_runtime.model.pydantic_ai_client",
                    level="WARNING",
                ) as captured:
                    failure = map_model_error(error)

                output = "\n".join(captured.output)
                self.assertEqual(failure.code, expected_code)
                self.assertIn(f"reason={expected_reason}", output)
                self.assertIn("request_id=request_123", output)
                self.assertNotIn("private-body-marker", output)

        unsafe_id = "request-id with private marker"
        with self.assertLogs(
            "eidos_runtime.model.pydantic_ai_client",
            level="WARNING",
        ) as captured:
            map_model_error(ModelHTTPError(
                400,
                "deepseek-flash",
                {"error": {"message": "opaque rejection"}},
                headers={"X-Request-Id": unsafe_id},
            ))
        output = "\n".join(captured.output)
        self.assertIn("request_id=None", output)
        self.assertNotIn(unsafe_id, output)

    def test_connection_closed_stream_maps_to_stable_retryable_failure(self) -> None:
        try:
            raise httpx.RemoteProtocolError("opaque transport detail")
        except httpx.RemoteProtocolError as cause:
            try:
                raise ModelAPIError("fixture", "opaque provider detail") from cause
            except ModelAPIError as wrapped:
                typed_failure = map_model_error(wrapped)
        self.assertEqual(typed_failure.code, "provider_unavailable")
        self.assertTrue(typed_failure.retryable)
        self.assertNotIn("opaque transport detail", typed_failure.model_dump_json())

        failures = [
            ModelAPIError(
                "fixture",
                "peer closed connection while reading incompletecaptured stream",
            ),
            ModelAPIError("fixture", "Connection error."),
            UnexpectedModelBehavior(
                "peer closed connection while reading incompletecaptured stream",
            ),
        ]

        for error in failures:
            with self.subTest(error=type(error).__name__):
                failure = map_model_error(error)
                self.assertEqual(failure.code, "provider_unavailable")
                self.assertTrue(failure.retryable)
                self.assertNotIn("peer closed connection", failure.model_dump_json())

    def test_explicit_cancel_does_not_become_provider_error(self) -> None:
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(ModelRequestError) as raised:
            self.client(_one_chunk).complete(
                (),
                cancel,
                lambda _delta: None,
                instructions=TEST_INSTRUCTIONS,
            )
        self.assertEqual(raised.exception.failure.code, "sampling_canceled")

    def test_cancel_stops_an_idle_stream_without_waiting_for_an_event(self) -> None:
        class IdleStream:
            def __init__(self) -> None:
                self.entered = threading.Event()
                self.canceled = threading.Event()

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args) -> None:
                return None

            def __aiter__(self):
                return self.events()

            async def events(self):
                self.entered.set()
                while not self.canceled.is_set():
                    await asyncio.sleep(0.001)
                if False:
                    yield None

            async def cancel(self) -> None:
                self.canceled.set()

            def get(self):
                return PAIModelResponse(parts=[])

        stream = IdleStream()
        cancel = threading.Event()
        result: list[BaseException] = []
        client = self.client(_one_chunk)

        def complete() -> None:
            try:
                client.complete(
                    (),
                    cancel,
                    lambda _delta: None,
                    instructions=TEST_INSTRUCTIONS,
                )
            except BaseException as error:
                result.append(error)

        with patch(
            "eidos_runtime.model.pydantic_ai_client.model_request_stream",
            return_value=stream,
        ):
            worker = threading.Thread(target=complete)
            worker.start()
            self.assertTrue(stream.entered.wait(timeout=1.0))
            cancel.set()
            self.assertTrue(stream.canceled.wait(timeout=1.0))
            worker.join(timeout=1.0)

        self.assertFalse(worker.is_alive())
        self.assertEqual(len(result), 1)
        self.assertIsInstance(result[0], ModelRequestError)
        self.assertEqual(result[0].failure.code, "sampling_canceled")

    def test_cancel_interrupts_stream_initialization_before_first_chunk(self) -> None:
        stream_started = threading.Event()
        stream_closed = threading.Event()
        release_stream = threading.Event()

        async def delayed_stream(_messages, _info):
            stream_started.set()
            try:
                while not release_stream.is_set():
                    await asyncio.sleep(0.01)
                yield "late"
            finally:
                stream_closed.set()

        client = self.client(delayed_stream)
        cancel = threading.Event()
        completed = threading.Event()
        result: list[BaseException] = []

        def complete() -> None:
            try:
                client.complete(
                    (),
                    cancel,
                    lambda _delta: None,
                    instructions=TEST_INSTRUCTIONS,
                )
            except BaseException as error:
                result.append(error)
            finally:
                completed.set()

        worker = threading.Thread(target=complete)
        worker.start()
        completed_promptly = False
        stream_closed_promptly = False
        try:
            self.assertTrue(stream_started.wait(timeout=1.0))
            cancel.set()
            completed_promptly = completed.wait(timeout=1.0)
            stream_closed_promptly = stream_closed.wait(timeout=1.0)
        finally:
            release_stream.set()
            worker.join(timeout=1.0)

        self.assertTrue(completed_promptly)
        self.assertTrue(stream_closed_promptly)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(result), 1)
        self.assertIsInstance(result[0], ModelRequestError)
        self.assertEqual(result[0].failure.code, "sampling_canceled")

        cancel.clear()
        response = client.complete(
            (),
            cancel,
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
        )
        self.assertEqual(response.text, "late")

    def test_client_remains_reusable_after_cancelled_call(self) -> None:
        client = self.client(_one_chunk)
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(ModelRequestError):
            client.complete(
                (),
                cancel,
                lambda _delta: None,
                instructions=TEST_INSTRUCTIONS,
            )

        response = client.complete(
            (),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
        )
        self.assertEqual(response.text, "done")

    def test_clients_share_kernel_and_client_close_does_not_stop_title_generation(self) -> None:
        kernel = RuntimeAsyncKernel()
        kernel.start()
        profile = ModelProfileSpec(
            provider_id="function",
            model_id="fixture",
            context_window_tokens=4_096,
            max_output_tokens=512,
            request_timeout_seconds=5.0,
        )
        first = PydanticAIModelClient(
            FunctionModel(stream_function=_one_chunk, model_name="first"),
            profile,
            async_kernel=kernel,
        )
        second = PydanticAIModelClient(
            FunctionModel(stream_function=_one_chunk, model_name="second"),
            profile,
            async_kernel=kernel,
        )
        try:
            first.close()
            self.assertEqual(
                second.generate_title("name this session", threading.Event()),
                "done",
            )
            self.assertEqual(
                second.complete(
                    (),
                    threading.Event(),
                    lambda _delta: None,
                    instructions=TEST_INSTRUCTIONS,
                ).text,
                "done",
            )
            self.assertFalse(any(
                thread.name.startswith("eidos-model-")
                for thread in threading.enumerate()
            ))
        finally:
            second.close()
            kernel.close()

    def test_deepseek_request_omits_unsupported_none_reasoning_effort(self) -> None:
        payloads: list[dict[str, object]] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            payloads.append(json.loads(request.content))
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=(
                    b'data: {"id":"response-1","object":"chat.completion.chunk",'
                    b'"created":0,"model":"deepseek-v4-flash",'
                    b'"choices":[{"index":0,"delta":{"content":"OK"},'
                    b'"finish_reason":null}]}\n\n'
                    b'data: {"id":"response-1","object":"chat.completion.chunk",'
                    b'"created":0,"model":"deepseek-v4-flash",'
                    b'"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
                    b'data: [DONE]\n\n'
                ),
            )

        http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        openai_client = AsyncOpenAI(
            api_key="sk-example-key-for-tests",
            base_url="https://api.deepseek.com",
            http_client=http_client,
        )
        kernel = RuntimeAsyncKernel()
        kernel.start()
        client = PydanticAIModelClient(
            OpenAIChatModel(
                "deepseek-v4-flash",
                provider=DeepSeekProvider(openai_client=openai_client),
            ),
            ModelProfileSpec(
                provider_id="deepseek",
                model_id="deepseek-v4-flash",
                context_window_tokens=802_816,
                max_output_tokens=8_192,
                request_timeout_seconds=120.0,
            ),
            openai_client=openai_client,
            async_kernel=kernel,
        )
        self.addCleanup(kernel.close)
        self.addCleanup(client.close)
        self.addCleanup(lambda: asyncio.run(http_client.aclose()))

        response = client.complete(
            ({"type": "user", "content": "Reply with OK."},),
            threading.Event(),
            lambda _delta: None,
            instructions=TEST_INSTRUCTIONS,
            allow_tools=False,
        )

        self.assertEqual(response.text, "OK")
        self.assertNotIn("reasoning_effort", payloads[0])
        self.assertEqual(payloads[0]["thinking"], {"type": "disabled"})

    def test_reasoning_selections_map_to_provider_request_settings(self) -> None:
        scenarios = [
            ("deepseek", "deepseek-flash", "none", {"type": "disabled"}, None),
            ("deepseek", "deepseek-flash", "high", {"type": "enabled"}, "high"),
            ("minimax", "MiniMax-M4", "low", None, "low"),
            ("minimax", "MiniMax-M4", "max", None, "max"),
            ("minimax", "MiniMax-M3", "none", {"type": "disabled"}, None),
            ("minimax", "MiniMax-M3", "thinking", {"type": "adaptive"}, None),
            ("kimi", "kimi-k3", "low", None, "low"),
            ("kimi", "kimi-k3", "max", None, "max"),
            ("zhipu", "glm-5.4", "low", None, "low"),
            ("zhipu", "glm-5.4", "max", None, "max"),
            ("volcengine", "volcengine-glm-5.4", "high", None, "high"),
            ("volcengine", "volcengine-glm-5.4", "max", None, "max"),
            ("volcengine", "kimi-k3.1-pro", "low", None, "low"),
            ("volcengine", "kimi-k3.1-pro", "high", None, "high"),
            ("volcengine", "kimi-k3.1-pro", "max", None, "max"),
            ("volcengine", "minimax-m4", "xhigh", None, "xhigh"),
            # Other Volcengine models remain without model-specific fields.
            ("volcengine", "glm-5.3-flash", "max", None, None),
        ]
        base_urls = {
            "deepseek": "https://api.deepseek.com",
            "minimax": "https://api.minimaxi.com/v1",
            "kimi": "https://api.moonshot.cn/v1",
            "zhipu": "https://open.bigmodel.cn/api/paas/v4",
            "volcengine": "https://ark.cn-beijing.volces.com/api/plan/v3",
        }

        for provider_id, model_id, selection, expected_thinking, expected_effort in scenarios:
            with self.subTest(provider=provider_id, selection=selection):
                payloads: list[dict[str, object]] = []

                async def handler(request: httpx.Request) -> httpx.Response:
                    payloads.append(json.loads(request.content))
                    return httpx.Response(
                        200,
                        headers={"content-type": "text/event-stream"},
                        content=(
                            b'data: {"id":"response-1","object":"chat.completion.chunk",'
                            b'"created":0,"model":"fixture-model",'
                            b'"choices":[{"index":0,"delta":{"content":"OK"},'
                            b'"finish_reason":null}]}\n\n'
                            b'data: {"id":"response-1","object":"chat.completion.chunk",'
                            b'"created":0,"model":"fixture-model",'
                            b'"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
                            b'data: [DONE]\n\n'
                        ),
                    )

                http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
                openai_client = AsyncOpenAI(
                    api_key="sk-example-key-for-tests",
                    base_url=base_urls[provider_id],
                    max_retries=0,
                    http_client=http_client,
                )
                if provider_id == "deepseek":
                    provider = DeepSeekProvider(openai_client=openai_client)
                elif provider_id == "kimi":
                    provider = MoonshotAIProvider(openai_client=openai_client)
                else:
                    provider = OpenAIProvider(openai_client=openai_client)
                kernel = RuntimeAsyncKernel()
                kernel.start()
                if model_id in {"kimi-k3.1-pro", "glm-5.4", "volcengine-glm-5.4", "MiniMax-M4", "minimax-m4"}:
                    spec = MODEL_CATALOG.profile(model_id)
                    config = MODEL_CATALOG.materialize(provider_id, model_id, "sk-example-key-for-tests")
                    snapshot = spec.snapshot(config, reasoning_selection=selection)
                    context = ({
                        "type": "user", "content": "Inspect this image.",
                        "inputImage": "cG5n", "mime": "image/png",
                    },)
                else:
                    spec = ModelProfileSpec(
                        provider_id=provider_id,
                        model_id=model_id,
                        context_window_tokens=4_096,
                        max_output_tokens=512,
                        request_timeout_seconds=5.0,
                    )
                    snapshot = None
                    context = ({"type": "user", "content": "Reply with OK."},)
                wire_model = spec.remote_model_id or model_id
                client = PydanticAIModelClient(
                    OpenAIChatModel(wire_model, provider=provider),
                    spec,
                    openai_client=openai_client,
                    profile_snapshot=snapshot,
                    reasoning_selection=selection,
                    async_kernel=kernel,
                )
                try:
                    response = client.complete(
                        context,
                        threading.Event(),
                        lambda _delta: None,
                        instructions=TEST_INSTRUCTIONS,
                        allow_tools=False,
                    )
                    self.assertEqual(response.text, "OK")
                    payload = payloads[0]
                    if expected_thinking is None:
                        self.assertNotIn("thinking", payload)
                    else:
                        self.assertEqual(payload.get("thinking"), expected_thinking)
                    if expected_effort is None:
                        self.assertNotIn("reasoning_effort", payload)
                    else:
                        self.assertEqual(payload.get("reasoning_effort"), expected_effort)
                    if model_id in {"kimi-k3.1-pro", "glm-5.4", "volcengine-glm-5.4", "MiniMax-M4", "minimax-m4"}:
                        self.assertEqual(payload["model"], wire_model)
                        image = payload["messages"][-1]["content"][-1]
                        self.assertEqual(image["type"], "image_url")
                        self.assertEqual(image["image_url"]["url"], "data:image/png;base64,cG5n")
                finally:
                    client.close()
                    kernel.close()
                    asyncio.run(http_client.aclose())


async def _one_chunk(_messages, _info):
    yield "done"


class InStreamErrorMappingTests(unittest.TestCase):
    """An error object after HTTP 200 has no status; it is a provider failure, not a rejected request."""

    def test_stream_failing_after_text_surfaces_as_a_retryable_provider_failure(self) -> None:
        async def stream(_messages, _info):
            yield "partial"
            raise ModelAPIError("fixture", "upstream timeout")

        client = PydanticAIModelClientTests("client").client(stream)
        with self.assertRaises(ModelRequestError) as raised:
            client.complete(({"type": "user", "content": "hi"},), threading.Event(), lambda _: None, instructions=TEST_INSTRUCTIONS)
        failure = raised.exception.failure
        self.assertEqual((failure.code, failure.reason, failure.retryable), ("provider_unavailable", "stream_interrupted", True))

    def test_unclassified_in_stream_error_is_retryable_and_never_an_invalid_request(self) -> None:
        for message in ("upstream timeout", "model overloaded, try again", "An error occurred during streaming"):
            with self.subTest(message=message):
                failure = map_model_error(ModelAPIError("fixture", message))
                self.assertEqual((failure.code, failure.reason, failure.retryable), ("provider_unavailable", "stream_interrupted", True))
                self.assertIsNone(failure.status_code)
                self.assertNotIn(message, failure.model_dump_json())

    def test_in_stream_error_that_names_a_limit_keeps_its_specific_meaning(self) -> None:
        rate = map_model_error(ModelAPIError("fixture", "Rate limit reached for requests"))
        self.assertEqual((rate.code, rate.retryable), ("rate_limited", True))
        quota = map_model_error(ModelAPIError("fixture", "You exceeded your current quota: insufficient_quota"))
        self.assertEqual((quota.code, quota.reason, quota.retryable), ("invalid_request", "insufficient_quota", False))
        context = map_model_error(ModelAPIError("fixture", "maximum context length is 128000 tokens"))
        self.assertEqual((context.code, context.retryable), ("context_exceeded", False))

    def test_http_rejection_and_malformed_response_stay_non_retryable(self) -> None:
        rejected = map_model_error(ModelHTTPError(400, "fixture", {"error": {"message": "bad parameter"}}))
        self.assertEqual((rejected.code, rejected.retryable), ("invalid_request", False))
        malformed = map_model_error(UnexpectedModelBehavior("Invalid response from openai chat completions endpoint"))
        self.assertEqual((malformed.code, malformed.retryable), ("protocol_error", False))

    def test_log_carries_fixed_diagnostics_but_not_the_provider_message(self) -> None:
        secret = "sk-live-0123456789abcdef private prompt text"
        with self.assertLogs("eidos_runtime.model.pydantic_ai_client", level="WARNING") as captured:
            map_model_error(ModelAPIError("fixture", f"upstream failed: {secret}"))
        output = "\n".join(captured.output)
        self.assertIn("exception_type=ModelAPIError", output)
        self.assertIn("mapped_code=provider_unavailable", output)
        self.assertIn("mapped_reason=stream_interrupted", output)
        self.assertIn("message_chars=", output)
        self.assertNotIn(secret, output)


if __name__ == "__main__":
    unittest.main()
