from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch as mock_patch


import sys

RUNTIME_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(RUNTIME_ROOT))

from eidos_runtime.model.client import (  # noqa: E402
    FunctionToolDefinition,
    ModelProfileSnapshot,
    ModelResponse,
    ModelToolCall,
    ScriptedModel,
)
from eidos_runtime.runtime.engine import RuntimeEngine  # noqa: E402
from eidos_runtime.runtime.approval import ApprovalDecision  # noqa: E402
from eidos_runtime.db.storage import ActiveRunError, SessionStore  # noqa: E402
from eidos_runtime.sandbox.seatbelt import (  # noqa: E402
    SeatbeltUnavailableError,
    is_seatbelt_ready,
)
from eidos_runtime.tools.workspace import (  # noqa: E402
    ToolCancelled,
    ToolExecutor,
    WorkspacePathError,
)
from eidos_runtime.workspace.search_driver import (  # noqa: E402
    WorkspaceSearchMatch,
    WorkspaceSearchResult,
)


class RuntimeLoopTests(unittest.TestCase):
    def setUp(self) -> None:
        self.seatbelt_ready = mock_patch(
            "eidos_runtime.runtime.tool_runtime.is_seatbelt_ready",
            return_value=True,
        )
        self.seatbelt_ready.start()
        self.addCleanup(self.seatbelt_ready.stop)
        self.temporary_directory = tempfile.TemporaryDirectory(prefix="eidos-loop-")
        root = Path(self.temporary_directory.name)
        self.data_directory = root / "data"
        self.workspace = root / "workspace"
        self.data_directory.mkdir(mode=0o700)
        self.workspace.mkdir()
        (self.workspace / "hello.txt").write_text("hello from workspace\n", encoding="utf-8")
        self.store = SessionStore(self.data_directory)
        self.store.initialize()
        self.session = self.store.create_session(str(self.workspace))

    def tearDown(self) -> None:
        self.store.close()
        self.temporary_directory.cleanup()

    def test_fake_model_reads_a_real_file_then_completes_with_final_answer(self) -> None:
        run, _user_item = self.store.create_run(self.session["id"], "Read hello.txt")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall("call-1", "read_file", {"path": "hello.txt"}),
                    )
                ),
                ModelResponse(text="The file says hello."),
            ]
        )
        notifications: list[dict[str, object]] = []

        RuntimeEngine(self.store, model, notifications.append).run(
            run["id"], threading.Event()
        )

        snapshot = self.store.read_session_snapshot(self.session["id"])
        self.assertEqual(snapshot["runs"][0]["status"], "succeeded")
        self.assertEqual(
            [item["kind"] for item in snapshot["items"]],
            ["user_message", "tool_call", "assistant_message"],
        )
        tool_item = snapshot["items"][1]
        self.assertEqual(tool_item["toolCall"]["toolName"], "read_file")
        result = json.loads(tool_item["toolCall"]["resultJson"])
        self.assertEqual(result["data"]["content"], "hello from workspace\n")
        self.assertEqual(model.contexts[1][-1]["type"], "tool_result")
        self.assertEqual(
            [notification["method"] for notification in notifications],
            [
                "run/started",
                "item/started",
                "item/completed",
                "item/started",
                "item/completed",
                "run/updated",
                "item/started",
                "item/delta",
                "item/completed",
                "run/completed",
            ],
        )

    def test_chat_completions_keeps_function_apply_patch_with_custom_flags_set(self) -> None:
        profile = ModelProfileSnapshot(
            provider_id="test",
            model_id="test",
            wire_api="chat_completions",
            context_window_tokens=8_192,
            max_output_tokens=512,
            request_timeout_seconds=5.0,
            supports_tools=True,
            supports_json_schema_output=False,
            supports_reasoning=False,
            supports_custom_tools=True,
            supports_tool_grammar=True,
        )
        run, _user_item = self.store.create_run(
            self.session["id"],
            "Inspect the workspace",
            model_id="test",
            model_profile=profile,
        )
        model = ScriptedModel([ModelResponse(text="done")])

        RuntimeEngine(self.store, model, lambda _message: None).run(
            run["id"], threading.Event()
        )

        apply_patch = next(
            definition
            for definition in model.tool_definitions_history[0]
            if definition.name == "apply_patch"
        )
        self.assertIsInstance(apply_patch, FunctionToolDefinition)

    def test_runtime_permissions_mark_direct_shell_as_network_requestable(self) -> None:
        run, _user_item = self.store.create_run(
            self.session["id"], "Check whether the shell can use the network"
        )
        model = ScriptedModel([ModelResponse(text="checked")])

        RuntimeEngine(self.store, model, lambda _message: None).run(
            run["id"], threading.Event()
        )

        self.assertIn(
            "run_shell",
            {definition.name for definition in model.tool_definitions_history[0]},
        )
        self.assertIn(
            "Network access may be requested through Approval",
            model.instructions_history[0],
        )
        self.assertNotIn(
            "Network access cannot be requested by the available runtime tools",
            model.instructions_history[0],
        )

    def test_multiple_read_tools_execute_in_declared_order(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Inspect workspace")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall("call-list", "list_files", {}),
                        ModelToolCall(
                            "call-read", "read_file", {"path": "hello.txt"}
                        ),
                    )
                ),
                ModelResponse(text="Inspection complete."),
            ]
        )

        RuntimeEngine(self.store, model, lambda _message: None).run(
            run["id"], threading.Event()
        )

        snapshot = self.store.read_session_snapshot(self.session["id"])
        tool_items = [item for item in snapshot["items"] if item.get("toolCall")]
        self.assertEqual(
            [item["toolCall"]["toolName"] for item in tool_items],
            ["list_files", "read_file"],
        )
        self.assertEqual(
            [entry["name"] for entry in model.contexts[1] if entry["type"] == "tool_result"],
            ["list_files", "read_file"],
        )

    def test_second_consecutive_empty_response_finalizes_the_run(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Invalid responses")
        model = ScriptedModel([ModelResponse(), ModelResponse()])

        RuntimeEngine(self.store, model, lambda _message: None).run(
            run["id"], threading.Event()
        )

        stopped = self.store.read_run(run["id"])
        self.assertEqual(stopped["status"], "stopped")
        self.assertEqual(stopped["stopReason"], "repeated_empty_response")
        self.assertEqual(len(model.contexts), 3)

    def test_repeated_tool_calls_are_reported_and_model_can_continue(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Keep reading")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            f"call-{index}",
                            "read_file",
                            {"path": "hello.txt"},
                        ),
                    )
                )
                for index in range(3)
            ]
            + [ModelResponse(text="The saved file result is enough to continue.")]
        )

        RuntimeEngine(self.store, model, lambda _message: None).run(
            run["id"], threading.Event()
        )

        completed = self.store.read_run(run["id"])
        self.assertEqual(completed["status"], "succeeded")
        self.assertEqual(len(model.contexts), 4)
        self.assertTrue(any(
            "Repeated tools did not advance the task" in str(item.get("content"))
            or "Do not repeat the same action" in str(item.get("content"))
            for item in model.contexts[2]
        ))
        results = self.store.connection.execute(
            "SELECT COUNT(*) FROM tool_calls WHERE tool_name='read_file'"
        ).fetchone()[0]
        self.assertLessEqual(results, 2)

    def test_second_active_run_is_rejected(self) -> None:
        self.store.create_run(self.session["id"], "First")

        with self.assertRaises(ActiveRunError):
            self.store.create_run(self.session["id"], "Second")

    def test_projection_safety_uses_bounded_history_without_forcing_compaction(self) -> None:
        for index in range(13):
            historical, _ = self.store.create_run(
                self.session["id"], f"{index}:" + "x" * (64 * 1024 - 3)
            )
            self.store.fail_run(historical["id"], "TEST_COMPLETE")
        run, _ = self.store.create_run(self.session["id"], "Continue")
        model = ScriptedModel([ModelResponse(text="continued")])
        notifications: list[dict[str, object]] = []

        RuntimeEngine(self.store, model, notifications.append).run(
            run["id"], threading.Event()
        )

        completed = self.store.read_run(run["id"])
        self.assertEqual(completed["status"], "succeeded")
        self.assertEqual(self.store.compaction_count(run["id"]), 0)
        self.assertEqual(len(model.contexts), 1)
        self.assertLessEqual(
            sum(len(str(item.get("content", "")).encode("utf-8")) for item in model.contexts[0]),
            8 * 1024 * 1024,
        )

    def test_cancel_prevents_a_late_model_result_from_succeeding_the_run(self) -> None:
        run, _user_item = self.store.create_run(self.session["id"], "Wait")
        model = BlockingModel()
        notifications: list[dict[str, object]] = []
        cancellation = threading.Event()
        worker = threading.Thread(
            target=RuntimeEngine(self.store, model, notifications.append).run,
            args=(run["id"], cancellation),
        )
        worker.start()
        self.assertTrue(model.started.wait(timeout=2))

        cancellation.set()
        canceled = self.store.cancel_run(run["id"])
        model.release.set()
        worker.join(timeout=2)

        self.assertFalse(worker.is_alive())
        self.assertEqual(canceled["status"], "canceled")
        persisted = self.store.read_run(run["id"])
        self.assertEqual(persisted["status"], "canceled")
        self.assertFalse(any(item["kind"] == "assistant_message" for item in self.store.read_session_snapshot(self.session["id"])["items"]))

    def test_initialize_requeues_safe_model_only_run_without_replay(self) -> None:
        run, _user_item = self.store.create_run(self.session["id"], "Model only")
        self.store.close()

        self.store = SessionStore(self.data_directory)
        self.store.initialize()

        persisted = self.store.read_run(run["id"])
        self.assertEqual(persisted["status"], "queued")
        self.assertIsNone(persisted.get("errorCode"))

    def test_workspace_new_file_is_atomically_written_without_approval(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Create notes.txt")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-patch",
                            "apply_patch",
                            {"patch": (
                                "*** Begin Patch\n"
                                "*** Add File: notes.txt\n"
                                "+approved\n"
                                "*** End Patch\n"
                            )},
                        ),
                    )
                ),
                ModelResponse(text="Created notes.txt."),
            ]
        )
        approvals: list[dict[str, object]] = []

        notifications: list[dict[str, object]] = []
        RuntimeEngine(
            self.store,
            model,
            notifications.append,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
        ).run(run["id"], threading.Event())

        self.assertEqual((self.workspace / "notes.txt").read_text(), "approved\n")
        self.assertEqual(approvals, [])
        snapshot = self.store.read_session_snapshot(self.session["id"])
        file_item = next(item for item in snapshot["items"] if item["kind"] == "file_change")
        self.assertEqual(file_item["status"], "completed")
        self.assertNotIn("approvalDecision", file_item["toolCall"])
        self.assertIn("+++ b/notes.txt", file_item["toolCall"]["changeDiff"])
        self.assertEqual(
            json.loads(file_item["toolCall"]["argumentsJson"]),
            {},
        )
        completed_notification = next(
            notification
            for notification in notifications
            if notification["method"] == "item/completed"
            and notification["params"]["item"]["kind"] == "file_change"
        )
        completed_tool = completed_notification["params"]["item"]["toolCall"]
        self.assertNotIn("argumentsJson", completed_tool)
        self.assertIn("+++ b/notes.txt", completed_tool["changeDiff"])

    def test_workspace_file_change_does_not_request_rejection(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Change hello.txt")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall("call-read", "read_file", {"path": "hello.txt"}),
                    )
                ),
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-patch",
                            "apply_patch",
                            {"patch": (
                                "*** Begin Patch\n"
                                "*** Update File: hello.txt\n"
                                "@@\n"
                                "-hello from workspace\n"
                                "+changed\n"
                                "*** End Patch\n"
                            )},
                        ),
                    )
                ),
                ModelResponse(text="The change was declined."),
            ]
        )

        approvals: list[object] = []
        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("reject"),
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual((self.workspace / "hello.txt").read_text(), "changed\n")
        snapshot = self.store.read_session_snapshot(self.session["id"])
        file_item = next(item for item in snapshot["items"] if item["kind"] == "file_change")
        self.assertEqual(file_item["status"], "completed")
        self.assertNotIn("approvalDecision", file_item["toolCall"])

    def test_workspace_file_change_never_calls_approval_callback(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Change hello.txt")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall("call-read", "read_file", {"path": "hello.txt"}),
                    )
                ),
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-patch",
                            "apply_patch",
                            {"patch": (
                                "*** Begin Patch\n"
                                "*** Update File: hello.txt\n"
                                "@@\n"
                                "-hello from workspace\n"
                                "+model change\n"
                                "*** End Patch\n"
                            )},
                        ),
                    )
                ),
                ModelResponse(text="The file was changed."),
            ]
        )

        approvals: list[object] = []

        def mutate_if_called(request, _cancel):
            approvals.append(request)
            (self.workspace / "hello.txt").write_text("external change\n")
            return ApprovalDecision("approve")

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            mutate_if_called,
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual((self.workspace / "hello.txt").read_text(), "model change\n")

    def test_existing_file_write_uses_internal_read_evidence(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Blind write")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-patch",
                            "apply_patch",
                            {"patch": (
                                "*** Begin Patch\n"
                                "*** Update File: hello.txt\n"
                                "@@\n"
                                "-hello from workspace\n"
                                "+blind\n"
                                "*** End Patch\n"
                            )},
                        ),
                    )
                ),
                ModelResponse(text="I need to read it first."),
            ]
        )
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request) or ApprovalDecision("approve"),
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual((self.workspace / "hello.txt").read_text(), "blind\n")

    def test_apply_patch_uses_patch_context_as_read_evidence(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Blind Patch")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-patch",
                            "apply_patch",
                            {"patch": (
                                "*** Begin Patch\n"
                                "*** Update File: hello.txt\n"
                                "@@\n"
                                "-hello from workspace\n"
                                "+blind\n"
                                "*** End Patch\n"
                            )},
                        ),
                    )
                ),
                ModelResponse(text="I need to read it first."),
            ]
        )
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request) or ApprovalDecision("approve"),
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual((self.workspace / "hello.txt").read_text(), "blind\n")

    def test_invalid_or_mismatched_patch_never_requests_approval(self) -> None:
        patches = ("*** Begin Patch\n*** Update File: hello.txt\n@@\n-other\n+new\n*** End Patch\n",)
        for index, patch_text in enumerate(patches):
            with self.subTest(patch=patch_text):
                run, _ = self.store.create_run(self.session["id"], "Invalid Patch")
                model = ScriptedModel(
                    [
                        ModelResponse(
                            tool_calls=(
                                ModelToolCall(
                                    f"call-read-{index}", "read_file", {"path": "hello.txt"}
                                ),
                            )
                        ),
                        ModelResponse(
                            tool_calls=(
                                ModelToolCall(
                                    f"call-patch-{index}",
                                    "apply_patch",
                                    {"patch": patch_text},
                                ),
                            )
                        ),
                        ModelResponse(text="The Patch could not be applied."),
                    ]
                )
                approvals: list[object] = []

                RuntimeEngine(
                    self.store,
                    model,
                    lambda _message: None,
                    lambda request, _cancel: approvals.append(request)
                    or ApprovalDecision("approve"),
                ).run(run["id"], threading.Event())

                self.assertEqual(approvals, [])
                snapshot = self.store.read_session_snapshot(self.session["id"])
                file_item = [
                    item for item in snapshot["items"] if item["kind"] == "file_change"
                ][-1]
                result = json.loads(file_item["toolCall"]["resultJson"])
                self.assertEqual(result["code"], "patch_context_mismatch")
                self.assertEqual(
                    (self.workspace / "hello.txt").read_text(),
                    "hello from workspace\n",
                )

    def test_invalid_apply_patch_arguments_stop_before_approval_or_side_effects(self) -> None:
        cases = (
            (
                "non_string_patch_field",
                {"patch": False},
            ),
            (
                "empty_structured_update",
                {
                    "changes": [{
                        "type": "update",
                        "path": "hello.txt",
                        "chunks": [{"oldLines": [], "newLines": []}],
                    }],
                },
            ),
        )
        for case_name, arguments in cases:
            with self.subTest(case=case_name):
                run, _ = self.store.create_run(self.session["id"], "Reject invalid patch")
                model = ScriptedModel([
                    ModelResponse(
                        tool_calls=(
                            ModelToolCall(
                                f"invalid-{case_name}",
                                "apply_patch",
                                arguments,
                            ),
                        ),
                    ),
                    ModelResponse(text="Recovered after invalid patch input."),
                ])
                approvals: list[object] = []

                RuntimeEngine(
                    self.store,
                    model,
                    lambda _message: None,
                    lambda request, _cancel: approvals.append(request)
                    or ApprovalDecision("approve"),
                ).run(run["id"], threading.Event())

                self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
                self.assertEqual(approvals, [])
                self.assertEqual(
                    (self.workspace / "hello.txt").read_text(),
                    "hello from workspace\n",
                )
                snapshot = self.store.read_session_snapshot(self.session["id"])
                run_items = [item for item in snapshot["items"] if item["runId"] == run["id"]]
                self.assertEqual(
                    [item["kind"] for item in run_items],
                    ["user_message", "file_change", "assistant_message"],
                )
                self.assertEqual(
                    self.store.connection.execute(
                        """
                        SELECT COUNT(*)
                        FROM tool_calls
                        JOIN items ON items.id = tool_calls.item_id
                        WHERE items.run_id = ?
                        """,
                        (run["id"],),
                    ).fetchone()[0],
                    1,
                )
                result_json = self.store.connection.execute(
                    """
                    SELECT result_json
                    FROM tool_calls
                    JOIN items ON items.id = tool_calls.item_id
                    WHERE items.run_id = ?
                    """,
                    (run["id"],),
                ).fetchone()[0]
                self.assertEqual(json.loads(result_json)["code"], "invalid_arguments")
                self.assertEqual(
                    self.store.connection.execute(
                        "SELECT COUNT(*) FROM approvals WHERE run_id = ?",
                        (run["id"],),
                    ).fetchone()[0],
                    0,
                )
                self.assertEqual(
                    self.store.connection.execute(
                        "SELECT COUNT(*) FROM durable_intents WHERE run_id = ?",
                        (run["id"],),
                    ).fetchone()[0],
                    0,
                )
                attempts = self.store.read_model_attempts(run["id"])
                self.assertEqual(
                    [attempt["status"] for attempt in attempts],
                    ["completed", "completed"],
                )
                self.assertIsNone(attempts[0]["errorCode"])

    def test_absolute_apply_patch_outside_is_tool_error_before_intent(self) -> None:
        outside = self.workspace.parent / "outside-absolute-patch.txt"
        run, _ = self.store.create_run(self.session["id"], "Reject an outside patch")
        model = ScriptedModel([
            ModelResponse(tool_calls=(
                ModelToolCall(
                    "outside-patch",
                    "apply_patch",
                    {"patch": (
                        f"*** Begin Patch\n*** Add File: {outside}\n"
                        "+must not write\n*** End Patch\n"
                    )},
                ),
            )),
            ModelResponse(text="I will keep the patch inside the workspace."),
        ])
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
        ).run(run["id"], threading.Event())

        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
        self.assertEqual(approvals, [])
        self.assertFalse(outside.exists())
        snapshot = self.store.read_session_snapshot(self.session["id"])
        file_item = next(
            item for item in snapshot["items"]
            if item["runId"] == run["id"] and item["kind"] == "file_change"
        )
        result = json.loads(file_item["toolCall"]["resultJson"])
        self.assertEqual(result["code"], "workspace_boundary_violation")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(
            self.store.connection.execute(
                "SELECT COUNT(*) FROM durable_intents WHERE run_id = ?",
                (run["id"],),
            ).fetchone()[0],
            0,
        )
        attempts = self.store.read_model_attempts(run["id"])
        self.assertEqual(
            [attempt["status"] for attempt in attempts],
            ["completed", "completed"],
        )

    def test_managed_shell_polls_without_repeating_the_command(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest("Seatbelt Shell integration requires a usable sandbox")
        run, _ = self.store.create_run(self.session["id"], "Wait for the command")
        store = self.store
        session_id = self.session["id"]
        completion_gate = self.workspace / "allow-command-finish"

        class PollingModel(ScriptedModel):
            poll_count = 0

            def complete(model, *args, **kwargs):
                if model._index:
                    snapshot = store.read_session_snapshot(session_id)
                    original = next(item for item in snapshot["items"] if item.get("toolCall", {}).get("providerCallId") == "start-command")
                    result = json.loads(original["toolCall"]["resultJson"])
                    if result["data"]["executionStatus"] == "exited":
                        response = ModelResponse(text="Command finished.")
                    elif model._index == 1:
                        response = ModelResponse(tool_calls=(ModelToolCall("read-during-command", "read_file", {"path": "hello.txt"}),))
                    elif model._index == 2:
                        response = ModelResponse(tool_calls=(ModelToolCall("conflicting-command", "run_shell", {"command": "touch must-not-exist"}),))
                    else:
                        if model._index > 30:
                            raise AssertionError("Managed command never finished")
                        model.poll_count += 1
                        # A poll of a background command waits until it ends,
                        # so release the command before the first poll.
                        if model.poll_count == 1:
                            completion_gate.touch()
                        response = ModelResponse(tool_calls=(ModelToolCall(f"poll-{model._index}", "write_stdin", {"sessionId": result["data"]["sessionId"], "yieldTimeMs": 250}),))
                    model.responses = (*model.responses, response)
                return super().complete(*args, **kwargs)

        model = PollingModel([ModelResponse(tool_calls=(ModelToolCall(
            "start-command", "run_shell", {"command": "printf 'ready\\n'; i=0; while [ ! -e allow-command-finish ]; do i=$((i + 1)); [ \"$i\" -ge 200 ] && exit 1; sleep 0.05; done; printf 'done\\n'", "yieldTimeMs": 250},
        ),))])
        RuntimeEngine(self.store, model, lambda _message: None, shell_available=True).run(run["id"], threading.Event())
        snapshot = self.store.read_session_snapshot(session_id)
        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
        self.assertTrue((self.workspace / "must-not-exist").exists())
        original = next(item for item in snapshot["items"] if item.get("toolCall", {}).get("providerCallId") == "start-command")
        result = json.loads(original["toolCall"]["resultJson"])
        self.assertEqual(result["data"]["stdout"], "ready\ndone\n")
        self.assertEqual(result["data"]["executionStatus"], "exited")
        polls = [item for item in snapshot["items"] if item.get("toolCall", {}).get("toolName") == "write_stdin"]
        self.assertGreaterEqual(len(polls), 1)
        self.assertEqual(self.store.connection.execute("SELECT COUNT(*) FROM durable_intents WHERE run_id = ? AND status != 'completed'", (run["id"],)).fetchone()[0], 0)


    def test_repeated_terminal_polls_stay_neutral_for_the_loop_guard(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest("Seatbelt Shell integration requires a usable sandbox")
        run, _ = self.store.create_run(self.session["id"], "Wait for the command")
        store = self.store
        session_id = self.session["id"]
        completion_gate = self.workspace / "allow-command-finish"

        class PollingModel(ScriptedModel):
            poll_count = 0

            def complete(model, *args, **kwargs):
                if model._index:
                    snapshot = store.read_session_snapshot(session_id)
                    original = next(item for item in snapshot["items"] if item.get("toolCall", {}).get("providerCallId") == "start-command")
                    result = json.loads(original["toolCall"]["resultJson"])
                    if result["data"]["executionStatus"] == "exited":
                        response = ModelResponse(text="Command finished.")
                    elif model._index == 1:
                        response = ModelResponse(tool_calls=(ModelToolCall("read-during-command", "read_file", {"path": "hello.txt"}),))
                    elif model._index == 2:
                        response = ModelResponse(tool_calls=(ModelToolCall("conflicting-command", "run_shell", {"command": "touch must-not-exist"}),))
                    else:
                        if model._index > 30:
                            raise AssertionError("Managed command never finished")
                        model.poll_count += 1
                        # A terminal session stays in the foreground, so each
                        # poll returns after its short wait.
                        if model.poll_count == 3:
                            completion_gate.touch()
                        response = ModelResponse(tool_calls=(ModelToolCall(f"poll-{model._index}", "write_stdin", {"sessionId": result["data"]["sessionId"], "yieldTimeMs": 250}),))
                    model.responses = (*model.responses, response)
                return super().complete(*args, **kwargs)

        model = PollingModel([ModelResponse(tool_calls=(ModelToolCall(
            "start-command", "run_shell", {"command": "printf 'ready\\n'; i=0; while [ ! -e allow-command-finish ]; do i=$((i + 1)); [ \"$i\" -ge 200 ] && exit 1; sleep 0.05; done; printf 'done\\n'", "yieldTimeMs": 250, "tty": True},
        ),))])
        RuntimeEngine(self.store, model, lambda _message: None, shell_available=True).run(run["id"], threading.Event())
        snapshot = self.store.read_session_snapshot(session_id)
        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
        self.assertTrue((self.workspace / "must-not-exist").exists())
        original = next(item for item in snapshot["items"] if item.get("toolCall", {}).get("providerCallId") == "start-command")
        result = json.loads(original["toolCall"]["resultJson"])
        self.assertIn("done", result["data"]["stdout"])
        self.assertEqual(result["data"]["executionStatus"], "exited")
        polls = [item for item in snapshot["items"] if item.get("toolCall", {}).get("toolName") == "write_stdin"]
        self.assertGreaterEqual(len(polls), 3)
        self.assertEqual(self.store.connection.execute("SELECT COUNT(*) FROM durable_intents WHERE run_id = ? AND status != 'completed'", (run["id"],)).fetchone()[0], 0)
    def test_managed_search_polls_do_not_trigger_loop_guard(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Wait for search")
        store = self.store
        session_id = self.session["id"]
        search_release = threading.Event()

        class SlowSearchDriver:
            def search(driver, request, cancel):
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline and not search_release.wait(0.01):
                    if cancel.is_set():
                        raise AssertionError("Search was canceled during polling")
                if not search_release.is_set():
                    raise AssertionError("Search polling did not release the fixture")
                return WorkspaceSearchResult(
                    (WorkspaceSearchMatch("hello.txt", 1, 1, "hello"),),
                    21,
                    False,
                    None,
                )

        original_init = ToolExecutor.__init__

        def initialize(executor, workspace, search_driver=None, **kwargs):
            original_init(
                executor,
                workspace,
                search_driver=SlowSearchDriver(),
                **kwargs,
            )

        class PollingModel(ScriptedModel):
            poll_count = 0

            def complete(model, *args, **kwargs):
                if model._index:
                    snapshot = store.read_session_snapshot(session_id)
                    tool_items = [
                        item
                        for item in snapshot["items"]
                        if item.get("toolCall", {}).get("toolName")
                        in {"search_text", "search_text_wait"}
                    ]
                    result = json.loads(tool_items[-1]["toolCall"]["resultJson"])
                    if result["code"] == "ok":
                        response = ModelResponse(text="Search finished.")
                    else:
                        model.poll_count += 1
                        if model.poll_count == 2:
                            search_release.set()
                        response = ModelResponse(
                            tool_calls=(
                                ModelToolCall(
                                    f"poll-search-{model._index}",
                                    "search_text_wait",
                                    {
                                        "sessionId": result["data"]["sessionId"],
                                        "yieldTimeMs": 250,
                                    },
                                ),
                            )
                        )
                    model.responses = (*model.responses, response)
                return super().complete(*args, **kwargs)

        model = PollingModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "start-search",
                            "search_text",
                            {"query": "hello", "yieldTimeMs": 250},
                        ),
                    )
                )
            ]
        )
        with mock_patch.object(ToolExecutor, "__init__", initialize):
            RuntimeEngine(self.store, model, lambda _message: None).run(
                run["id"], threading.Event()
            )

        snapshot = self.store.read_session_snapshot(session_id)
        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
        polls = [
            item
            for item in snapshot["items"]
            if item.get("toolCall", {}).get("toolName") == "search_text_wait"
        ]
        self.assertGreaterEqual(len(polls), 2)

    def test_default_shell_runs_in_sandbox_without_approval(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest(
                "Seatbelt Shell integration requires a currently usable sandbox-exec and static resources"
            )
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": "printf shell-ok", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Command completed."),
            ]
        )

        approvals: list[object] = []
        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        self.assertEqual(
            json.loads(command_item["toolCall"]["argumentsJson"]),
            {"command": "printf shell-ok", "yieldTimeMs": 5000},
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["data"]["stdout"], "shell-ok")
        self.assertEqual(result["data"]["stderr"], "")
        self.assertEqual(approvals, [])

    def test_shell_accepts_workspace_absolute_cwd(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest(
                "Seatbelt Shell integration requires a currently usable sandbox-exec and static resources"
            )
        cwd = self.workspace / "nested"
        cwd.mkdir()
        run, _ = self.store.create_run(self.session["id"], "Run from an absolute cwd")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": "pwd",
                                "cwd": str(cwd.resolve()),
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Command completed."),
            ]
        )
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"]
            if item["runId"] == run["id"] and item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["data"]["stdout"].strip(), str(cwd.resolve()))
        self.assertEqual(approvals, [])

    def test_shell_absolute_cwd_outside_workspace_is_tool_error_before_intent(self) -> None:
        outside = self.workspace.parent / "outside-shell-cwd"
        run, _ = self.store.create_run(self.session["id"], "Reject an outside cwd")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": "pwd",
                                "cwd": str(outside),
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="I will use a workspace cwd."),
            ]
        )
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")
        self.assertEqual(approvals, [])
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"]
            if item["runId"] == run["id"] and item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["outcome"], "error")
        self.assertEqual(result["code"], "workspace_boundary_violation")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(
            self.store.connection.execute(
                "SELECT COUNT(*) FROM durable_intents WHERE run_id = ?",
                (run["id"],),
            ).fetchone()[0],
            0,
        )

    def test_successful_first_shell_with_incomplete_manifest_continues_run(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Inspect a large repo")
        command = 'ls . && echo "---" && ls codex-rs 2>/dev/null'
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": command, "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Inspection continued after Shell."),
            ]
        )
        shell_result = {
            "schemaVersion": 1,
            "toolName": "run_shell",
            "outcome": "success",
            "code": "ok",
            "summary": "Command completed",
            "data": {
                "exitCode": 0,
                "stdout": "hello.txt\n---\n",
                "stderr": "",
                "truncated": False,
                "termination": "exit",
                "executionStatus": "exited",
                "durationMs": 1,
            },
            "sideEffectsMayExist": True,
        }

        with (
            mock_patch(
                "eidos_runtime.runtime.shell_process_manager.ShellProcessManager.start",
                return_value=shell_result,
            ),
            mock_patch.object(
                ToolExecutor,
                "refresh_workspace_index",
                side_effect=WorkspacePathError("WORKSPACE_INDEX_INCOMPLETE"),
            ),
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda _request, _cancel: ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(command_item["toolCall"]["status"], "completed")
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["code"], "ok")
        self.assertEqual(result["data"]["exitCode"], 0)
        self.assertEqual(result["data"]["termination"], "exit")
        self.assertEqual(result["data"]["workspaceChangeState"], "unknown")
        self.assertTrue(result["data"]["workspaceDiffIncomplete"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(len(model.contexts), 2)
        persisted_run = self.store.read_run(run["id"])
        self.assertEqual(persisted_run["status"], "succeeded")
        self.assertEqual(
            tuple(self.store.connection.execute(
                """
                SELECT reconciliation_required, side_effects_may_exist
                FROM runs WHERE id = ?
                """,
                (run["id"],),
            ).fetchone()),
            (0, 0),
        )
        self.assertEqual(
            self.store.connection.execute(
                "SELECT status FROM durable_intents WHERE run_id = ?",
                (run["id"],),
            ).fetchone()[0],
            "completed",
        )
        self.assertEqual(
            self.store.connection.execute(
                """
                SELECT COUNT(*) FROM events
                WHERE run_id = ? AND event_type = 'reconciliation.required'
                """,
                (run["id"],),
            ).fetchone()[0],
            0,
        )
        self.assertEqual(
            self.store.connection.execute(
                "SELECT COUNT(*) FROM steps WHERE run_id = ? AND status = 'completed'",
                (run["id"],),
            ).fetchone()[0],
            2,
        )

    def test_unavailable_shell_fails_before_approval_or_execution(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        sentinel = self.workspace / "must-not-exist"
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": f"/usr/bin/touch {sentinel}",
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Shell is unavailable."),
            ]
        )
        approvals: list[object] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=False,
        ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["code"], "sandbox_unavailable")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertEqual(approvals, [])
        self.assertFalse(sentinel.exists())

    def test_dynamic_seatbelt_unavailable_before_approval_starts_nothing(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        sentinel = self.workspace / "must-not-exist"
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": f"/usr/bin/touch {sentinel}",
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Shell is unavailable."),
            ]
        )
        approvals: list[object] = []

        with (
            mock_patch(
                "eidos_runtime.runtime.tool_runtime.is_seatbelt_ready",
                return_value=False,
            ),
            mock_patch(
                "eidos_runtime.sandbox.shell.subprocess.Popen",
                side_effect=AssertionError("process must not start"),
            ),
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda request, _cancel: approvals.append(request)
                or ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["code"], "sandbox_unavailable")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(result["data"]["termination"], "not_started")
        self.assertEqual(approvals, [])
        self.assertEqual(
            self.store.connection.execute(
                "SELECT COUNT(*) FROM durable_intents WHERE run_id = ?",
                (run["id"],),
            ).fetchone()[0],
            0,
        )
        self.assertFalse(sentinel.exists())

    def test_dynamic_seatbelt_unavailable_without_approval_never_spawns(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        sentinel = self.workspace / "must-not-exist"
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": f"/usr/bin/touch {sentinel}",
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Shell is unavailable."),
            ]
        )
        approvals: list[object] = []

        with (
            mock_patch(
                "eidos_runtime.runtime.tool_runtime.is_seatbelt_ready",
                return_value=True,
            ),
            mock_patch(
                "eidos_runtime.sandbox.seatbelt.SeatbeltProfile.command",
                side_effect=SeatbeltUnavailableError(
                    "internal seatbelt diagnostic must stay private"
                ),
            ),
            mock_patch(
                "eidos_runtime.sandbox.shell.subprocess.Popen",
                side_effect=AssertionError("process must not start"),
            ) as popen,
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda request, _cancel: approvals.append(request)
                or ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result_json = command_item["toolCall"]["resultJson"]
        result = json.loads(result_json)
        self.assertEqual(approvals, [])
        self.assertEqual(result["code"], "sandbox_unavailable")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(result["data"]["termination"], "not_started")
        self.assertNotIn("internal seatbelt diagnostic", result_json)
        self.assertNotEqual(result["code"], "TOOL_EXECUTION_FAILED")
        self.assertEqual(
            self.store.connection.execute(
                "SELECT status FROM durable_intents WHERE run_id = ?",
                (run["id"],),
            ).fetchone()[0],
            "completed",
        )
        self.assertFalse(sentinel.exists())
        popen.assert_not_called()

    def test_rejected_shell_permission_expansion_has_zero_side_effects(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Reject a command")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": "touch rejected.txt",
                                "networkAccess": "request",
                                "justification": "Fixture requests network access",
                            },
                        ),
                    )
                ),
                ModelResponse(text="Command rejected."),
            ]
        )

        approvals: list[dict[str, object]] = []
        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: (
                approvals.append(request) or ApprovalDecision("reject")
            ),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(len(approvals), 1)
        self.assertEqual(approvals[0]["sandboxPermissions"], "with_additional_permissions")
        self.assertTrue(approvals[0]["networkEnabled"])
        self.assertEqual(
            self.store.connection.execute(
                """
                SELECT COUNT(*) FROM tool_attempts
                JOIN tool_calls ON tool_calls.id = tool_attempts.tool_call_id
                JOIN items ON items.id = tool_calls.item_id
                WHERE items.run_id = ?
                """,
                (run["id"],),
            ).fetchone()[0],
            0,
        )
        self.assertFalse((self.workspace / "rejected.txt").exists())

    def test_approved_shell_network_request_runs_once_in_seatbelt(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest(
                "Seatbelt Shell integration requires a currently usable sandbox-exec and static resources"
            )
        run, _ = self.store.create_run(
            self.session["id"], "Run a command that requests network access"
        )
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": "printf network-request-approved",
                                "networkAccess": "request",
                                "justification": "The command may need network access",
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Command completed."),
            ]
        )
        approvals: list[dict[str, object]] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: (
                approvals.append(request) or ApprovalDecision("approve")
            ),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(len(approvals), 1)
        self.assertTrue(approvals[0]["networkEnabled"])
        attempts = self.store.connection.execute(
            """
            SELECT sandbox_type, effective_permissions_json
            FROM tool_attempts
            JOIN tool_calls ON tool_calls.id = tool_attempts.tool_call_id
            JOIN items ON items.id = tool_calls.item_id
            WHERE items.run_id = ?
            ORDER BY tool_attempts.ordinal
            """,
            (run["id"],),
        ).fetchall()
        self.assertEqual(len(attempts), 1)
        self.assertEqual(attempts[0]["sandbox_type"], "macos_seatbelt")
        self.assertTrue(
            json.loads(attempts[0]["effective_permissions_json"])["networkEnabled"]
        )
        self.assertEqual(
            self.store.connection.execute(
                """
                SELECT COUNT(*)
                FROM tool_attempts
                JOIN tool_calls ON tool_calls.id = tool_attempts.tool_call_id
                JOIN items ON items.id = tool_calls.item_id
                WHERE items.run_id = ? AND tool_attempts.sandbox_type = 'none'
                """,
                (run["id"],),
            ).fetchone()[0],
            0,
        )
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["data"]["stdout"], "network-request-approved")

    def test_approved_shell_git_write_commits_inside_seatbelt(self) -> None:
        if not is_seatbelt_ready():
            self.skipTest(
                "Seatbelt Git integration requires a currently usable sandbox-exec"
            )
        subprocess.run(
            ["git", "init", "-q", "-b", "main"],
            cwd=self.workspace,
            check=True,
        )
        subprocess.run(
            ["git", "config", "user.name", "Eidos Test"],
            cwd=self.workspace,
            check=True,
        )
        subprocess.run(
            ["git", "config", "user.email", "eidos@example.com"],
            cwd=self.workspace,
            check=True,
        )
        run, _ = self.store.create_run(
            self.session["id"],
            "Commit the workspace change",
        )
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {
                                "command": (
                                    "git add hello.txt && "
                                    "git commit -m 'Commit from approved shell'"
                                ),
                                "gitWriteAccess": "request",
                                "justification": "Commit the requested workspace change",
                                "yieldTimeMs": 5000,
                            },
                        ),
                    )
                ),
                ModelResponse(text="Commit completed."),
            ]
        )
        approvals: list[dict[str, object]] = []

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: (
                approvals.append(request) or ApprovalDecision("approve")
            ),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(len(approvals), 1)
        self.assertEqual(
            approvals[0]["additionalWriteAccess"],
            [str((self.workspace / ".git").resolve())],
        )
        self.assertEqual(approvals[0]["additionalFileSystemAccess"], [{
            "path": str((self.workspace / ".git").resolve()), "access": "write", "recursive": True,
        }])
        subject = subprocess.run(
            ["git", "log", "-1", "--format=%s"],
            cwd=self.workspace,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        self.assertEqual(subject, "Commit from approved shell")
        attempt = self.store.connection.execute(
            """
            SELECT sandbox_type, effective_permissions_json
            FROM tool_attempts
            JOIN tool_calls ON tool_calls.id = tool_attempts.tool_call_id
            JOIN items ON items.id = tool_calls.item_id
            WHERE items.run_id = ?
            """,
            (run["id"],),
        ).fetchone()
        self.assertEqual(attempt["sandbox_type"], "macos_seatbelt")
        self.assertTrue(
            any(
                entry["resolvedPath"] == str((self.workspace / ".git").resolve())
                and entry["access"] == "write"
                for entry in json.loads(
                    attempt["effective_permissions_json"]
                )["entries"]
            )
        )

    def test_shell_workspace_rebind_before_execution_never_runs_in_replacement(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run safely")
        replacement = self.workspace.parent / "replacement"
        replacement.mkdir()
        moved = self.workspace.parent / "moved-workspace"
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": "touch escaped.txt", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Command was blocked."),
            ]
        )

        original_prepare = ToolExecutor.prepare_shell
        calls = 0

        def rebind_on_second_prepare(executor, value, cancel):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.workspace.rename(moved)
                replacement.rename(self.workspace)
            return original_prepare(executor, value, cancel)

        with mock_patch(
            "eidos_runtime.runtime.run_resources.ToolExecutor.prepare_shell",
            side_effect=rebind_on_second_prepare,
            autospec=True,
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda _request, _cancel: ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        self.assertFalse((self.workspace / "escaped.txt").exists())
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["code"], "workspace_identity_changed")

    def test_unrelated_sensitive_workspace_file_does_not_block_default_shell(self) -> None:
        (self.workspace / "private.pem").write_text("secret", encoding="utf-8")
        run, _ = self.store.create_run(self.session["id"], "Read secrets")
        approvals: list[dict[str, object]] = []
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": "cat private.pem", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Command was blocked."),
            ]
        )

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertNotEqual(result["code"], "sensitive_workspace_content")
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["data"]["workspaceChangeState"], "unknown")
        self.assertTrue(result["data"]["workspaceDiffIncomplete"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertEqual(len(model.contexts), 2)
        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")

    def test_default_shell_write_with_hard_link_preserves_known_exit(self) -> None:
        external = self.workspace.parent / "external.txt"
        external.write_text("outside\n", encoding="utf-8")
        os.link(external, self.workspace / "linked.txt")
        run, _ = self.store.create_run(self.session["id"], "Modify linked file")
        approvals: list[dict[str, object]] = []
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": "printf changed > linked.txt", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Command was blocked."),
            ]
        )

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual(external.read_text(encoding="utf-8"), "changed")
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(result["code"], "ok")
        self.assertEqual(result["data"]["termination"], "exit")
        self.assertEqual(result["data"]["exitCode"], 0)
        self.assertTrue(result["sideEffectsMayExist"])
        self.assertFalse(result["reconciliationRequired"])
        self.assertTrue(result["data"]["workspaceDiffIncomplete"])
        self.assertEqual(result["data"]["workspaceChangeState"], "unknown")
        self.assertEqual(self.store.read_run(run["id"])["status"], "succeeded")

    def test_read_only_shell_does_not_block_on_unrelated_hard_link(self) -> None:
        external = self.workspace.parent / "external.txt"
        external.write_text("outside\n", encoding="utf-8")
        os.link(external, self.workspace / "linked.txt")
        run, _ = self.store.create_run(self.session["id"], "Inspect workspace")
        approvals: list[dict[str, object]] = []
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell",
                            "run_shell",
                            {"command": "ls -la", "yieldTimeMs": 5000},
                        ),
                    )
                ),
                ModelResponse(text="Workspace inspected."),
            ]
        )

        RuntimeEngine(
            self.store,
            model,
            lambda _message: None,
            lambda request, _cancel: approvals.append(request)
            or ApprovalDecision("approve"),
            shell_available=True,
        ).run(run["id"], threading.Event())

        self.assertEqual(approvals, [])
        self.assertEqual(external.read_text(encoding="utf-8"), "outside\n")
        snapshot = self.store.read_session_snapshot(self.session["id"])
        command_item = next(
            item for item in snapshot["items"] if item["kind"] == "command_execution"
        )
        result = json.loads(command_item["toolCall"]["resultJson"])
        self.assertNotEqual(result["code"], "unsupported_workspace_hardlink")

    def test_cancel_during_shell_preflight_cancels_run_without_internal_error(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell", "run_shell", {"command": "printf safe"}
                        ),
                    )
                )
            ]
        )

        with mock_patch(
            "eidos_runtime.runtime.run_resources.ToolExecutor.prepare_shell",
            side_effect=ToolCancelled(),
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda _request, _cancel: ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        completed = self.store.read_run(run["id"])
        self.assertEqual(completed["status"], "canceled")
        self.assertNotEqual(completed.get("errorCode"), "INTERNAL_ERROR")

    def test_cancel_during_post_approval_shell_recheck_cancels_run(self) -> None:
        run, _ = self.store.create_run(self.session["id"], "Run a command")
        model = ScriptedModel(
            [
                ModelResponse(
                    tool_calls=(
                        ModelToolCall(
                            "call-shell", "run_shell", {"command": "printf safe"}
                        ),
                    )
                )
            ]
        )
        original_prepare = ToolExecutor.prepare_shell
        calls = 0

        def cancel_on_second_scan(executor, value, cancel):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise ToolCancelled
            return original_prepare(executor, value, cancel)

        with mock_patch(
            "eidos_runtime.runtime.run_resources.ToolExecutor.prepare_shell",
            side_effect=cancel_on_second_scan,
            autospec=True,
        ):
            RuntimeEngine(
                self.store,
                model,
                lambda _message: None,
                lambda _request, _cancel: ApprovalDecision("approve"),
                shell_available=True,
            ).run(run["id"], threading.Event())

        completed = self.store.read_run(run["id"])
        self.assertEqual(calls, 2)
        self.assertEqual(completed["status"], "canceled")
        self.assertIsNotNone(completed["cancelCompletedAt"])
        self.assertIsNone(completed.get("cancelFailureCode"))


class ToolExecutorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory(prefix="eidos-tools-")
        self.workspace = Path(self.temporary_directory.name)
        (self.workspace / "src").mkdir()
        (self.workspace / "src" / "app.py").write_text(
            "print('needle')\n", encoding="utf-8"
        )
        (self.workspace / ".env").write_text("SECRET=value\n", encoding="utf-8")
        self.executor = ToolExecutor(self.workspace)

    def tearDown(self) -> None:
        self.executor.close()
        self.temporary_directory.cleanup()

    def test_list_read_and_literal_search_are_bounded_to_workspace(self) -> None:
        listed = self.executor.execute("list_files", {}, threading.Event())
        read = self.executor.execute(
            "read_file", {"path": "src/app.py"}, threading.Event()
        )
        searched = self.executor.execute(
            "search_text", {"query": "needle"}, threading.Event()
        )

        self.assertEqual(listed["outcome"], "success")
        self.assertIn("src/app.py", listed["data"]["paths"])
        self.assertEqual(read["data"]["content"], "print('needle')\n")
        self.assertEqual(searched["data"]["matches"][0]["path"], "src/app.py")

    def test_unavailable_seatbelt_leaves_new_and_existing_targets_unchanged(self) -> None:
        existing = self.workspace / "existing.txt"
        existing.write_text("base\n", encoding="utf-8")

        with mock_patch(
            "eidos_runtime.sandbox.seatbelt.is_seatbelt_usable",
            return_value=False,
        ):
            for path, content in (
                ("new.txt", "new\n"),
                ("existing.txt", "changed\n"),
            ):
                with self.subTest(path=path):
                    prepared = self.executor.prepare_file_change(
                        "write_file",
                        {"path": path, "content": content},
                        threading.Event(),
                    )
                    assert not isinstance(prepared, dict)
                    result = self.executor.commit_file_change(
                        "write_file", prepared, threading.Event()
                    )

                    self.assertEqual(result["code"], "sandbox_unavailable")
                    self.assertFalse(result["sideEffectsMayExist"])
                    self.assertEqual(list(self.workspace.glob(".eidos-*.tmp")), [])

        self.assertFalse((self.workspace / "new.txt").exists())
        self.assertEqual(existing.read_text(encoding="utf-8"), "base\n")

    def test_sensitive_names_are_readable_and_escaping_paths_are_rejected(self) -> None:
        sensitive = self.executor.execute(
            "read_file", {"path": ".env"}, threading.Event()
        )
        escaping = self.executor.execute(
            "read_file", {"path": "../outside"}, threading.Event()
        )

        self.assertEqual(sensitive["outcome"], "success")
        self.assertEqual(sensitive["data"]["content"], "SECRET=value\n")
        self.assertEqual(escaping["code"], "invalid_arguments")

    def test_sensitive_file_content_is_returned_raw(self) -> None:
        (self.workspace / "notes.txt").write_text(
            "public line\npassword=hunter2\n", encoding="utf-8"
        )
        result = self.executor.execute(
            "read_file", {"path": "notes.txt"}, threading.Event()
        )
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(
            result["data"]["content"], "public line\npassword=hunter2\n"
        )

    def test_metadata_directories_are_write_protected(self) -> None:
        for name in (".git", ".agents", ".eidos"):
            with self.subTest(name=name):
                (self.workspace / name).mkdir()
                prepared = self.executor.prepare_file_change(
                    "write_file",
                    {"path": f"{name}/config.toml", "content": "value\n"},
                    threading.Event(),
                )
                self.assertIsInstance(prepared, dict)
                assert isinstance(prepared, dict)
                self.assertEqual(prepared["code"], "permission_not_requestable")

                (self.workspace / name / "config.toml").write_text(
                    "value\n", encoding="utf-8"
                )
                read = self.executor.execute(
                    "read_file",
                    {"path": f"{name}/config.toml"},
                    threading.Event(),
                )
                self.assertEqual(read["outcome"], "success")
                self.assertEqual(read["data"]["content"], "value\n")

    def test_read_file_size_tiers_and_line_ranges_are_bounded(self) -> None:
        medium = self.workspace / "medium.txt"
        medium.write_text("a" * (300 * 1024), encoding="utf-8")
        huge = self.workspace / "huge.txt"
        huge.write_text("b" * (16 * 1024 * 1024 + 1), encoding="utf-8")
        lines = self.workspace / "lines.txt"
        lines.write_text("".join(f"line {number}\n" for number in range(1, 21)), encoding="utf-8")

        truncated = self.executor.execute(
            "read_file", {"path": "medium.txt"}, threading.Event()
        )
        rejected = self.executor.execute(
            "read_file", {"path": "huge.txt"}, threading.Event()
        )
        ranged = self.executor.execute(
            "read_file_range",
            {"path": "lines.txt", "startLine": 3, "endLine": 5},
            threading.Event(),
        )

        self.assertTrue(truncated["data"]["truncated"])
        self.assertEqual(truncated["data"]["truncationReason"], "head_tail")
        self.assertEqual(rejected["code"], "file_too_large")
        self.assertEqual(ranged["data"]["content"], "line 3\nline 4\nline 5\n")
        self.assertEqual(ranged["data"]["nextLine"], 6)

    def test_read_file_classifies_binary_and_non_utf8_content(self) -> None:
        (self.workspace / "binary.dat").write_bytes(b"text\x00binary")
        (self.workspace / "latin1.txt").write_bytes(b"caf\xe9")
        binary = self.executor.execute(
            "read_file", {"path": "binary.dat"}, threading.Event()
        )
        encoded = self.executor.execute(
            "read_file", {"path": "latin1.txt"}, threading.Event()
        )
        self.assertEqual(binary["code"], "binary_file")
        self.assertEqual(encoded["code"], "invalid_utf8")

    def test_search_is_ascii_case_insensitive_and_rejects_multiline_query(self) -> None:
        (self.workspace / "case.txt").write_text("Alpha NEEDLE omega\n", encoding="utf-8")
        result = self.executor.execute(
            "search_text", {"query": "needle"}, threading.Event()
        )
        invalid = self.executor.execute(
            "search_text", {"query": "one\ntwo"}, threading.Event()
        )

        self.assertEqual(result["data"]["matches"][0]["column"], 7)
        self.assertEqual(invalid["code"], "invalid_arguments")

    def test_delete_file_prepares_full_diff_and_commits_one_file(self) -> None:
        target = self.workspace / "delete-me.txt"
        target.write_text("remove me\n", encoding="utf-8")
        prepared = self.executor.prepare_file_change(
            "delete_file", {"path": "delete-me.txt"}, threading.Event()
        )
        self.assertFalse(isinstance(prepared, dict), prepared)
        assert not isinstance(prepared, dict)
        self.assertTrue(prepared.delete)
        self.assertIn("+++ /dev/null", prepared.diff)

        result = self.executor.commit_file_change(
            "delete_file", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "success")
        self.assertFalse(target.exists())

    def test_all_results_use_the_versioned_canonical_contract(self) -> None:
        result = self.executor.execute("list_files", {}, threading.Event())
        self.assertEqual(result["schemaVersion"], 1)
        self.assertEqual(result["toolContractVersion"], 1)
        self.assertEqual(result["reconciliationRequired"], False)

    def test_read_and_search_never_expose_an_external_hard_link(self) -> None:
        outside = self.workspace.parent / f"{self.workspace.name}-outside-secret.txt"
        outside.write_text("external-hardlink-secret\n", encoding="utf-8")
        os.link(outside, self.workspace / "notes.txt")
        try:
            read = self.executor.execute(
                "read_file", {"path": "notes.txt"}, threading.Event()
            )
            searched = self.executor.execute(
                "search_text", {"query": "external-hardlink-secret"}, threading.Event()
            )
        finally:
            outside.unlink(missing_ok=True)

        self.assertEqual(read["outcome"], "error")
        self.assertEqual(read["code"], "unsupported_file_hardlink")
        self.assertEqual(searched["outcome"], "success")
        self.assertEqual(searched["data"]["matches"], [])
        self.assertNotIn("external-hardlink-secret", json.dumps(searched))

    def test_shell_preflight_allows_dependency_source_and_public_certificates(self) -> None:
        source = self.workspace / ".venv" / "lib" / "package"
        source.mkdir(parents=True)
        (source / "token.py").write_text("TOKEN_KIND = 'name'\n", encoding="utf-8")
        (source / "cacert.pem").write_text(
            "-----BEGIN CERTIFICATE-----\npublic-ca\n-----END CERTIFICATE-----\n",
            encoding="utf-8",
        )
        javascript = self.workspace / "node_modules" / "package"
        javascript.mkdir(parents=True)
        (javascript / "credentials.js").write_text(
            "export const credentialType = 'fixture';\n", encoding="utf-8"
        )

        identity = self.executor.prepare_shell(".", threading.Event())

        self.assertEqual(identity.path, self.workspace.resolve())

    def test_prepare_shell_accepts_workspace_absolute_cwd(self) -> None:
        nested = self.workspace / "nested"
        nested.mkdir()

        identity = self.executor.prepare_shell(str(nested.resolve()), threading.Event())

        self.assertEqual(identity.path, nested.resolve())

    def test_prepare_shell_rejects_absolute_cwd_outside_workspace(self) -> None:
        outside = self.workspace.parent / "outside-shell-cwd"

        with self.assertRaises(WorkspacePathError) as raised:
            self.executor.prepare_shell(str(outside), threading.Event())

        self.assertEqual(raised.exception.code, "workspace_boundary_violation")

    def test_replacing_workspace_path_cannot_rebind_an_existing_executor(self) -> None:
        original = self.workspace / "original"
        outside = self.workspace / "outside"
        original.mkdir()
        outside.mkdir()
        (outside / "outside.txt").write_text("outside", encoding="utf-8")
        executor = ToolExecutor(original)
        try:
            original.rename(self.workspace / "moved")
            original.symlink_to(outside, target_is_directory=True)

            result = executor.execute(
                "read_file", {"path": "outside.txt"}, threading.Event()
            )

            self.assertEqual(result["code"], "workspace_identity_changed")
        finally:
            executor.close()

    def test_codex_patch_prepares_and_commits_expected_content(self) -> None:
        prepared = self.executor.prepare_file_change(
            "apply_patch",
            {"patch": (
                "*** Begin Patch\n"
                "*** Update File: src/app.py\n"
                "@@\n"
                "-print('needle')\n"
                "+print('updated')\n"
                "*** End Patch\n"
            )},
            threading.Event(),
        )
        self.assertFalse(isinstance(prepared, dict), prepared)
        assert not isinstance(prepared, dict)

        result, _delta = self.executor.commit_patch(
            "apply_patch", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "success")
        self.assertEqual(
            (self.workspace / "src" / "app.py").read_text(), "print('updated')\n"
        )

    def test_codex_patch_with_bare_context_prepares_and_commits_expected_content(
        self,
    ) -> None:
        prepared = self.executor.prepare_file_change(
            "apply_patch",
            {"patch": (
                "*** Begin Patch\n"
                "*** Update File: src/app.py\n"
                "@@\n"
                "-print('needle')\n"
                "+print('updated')\n"
                "*** End Patch\n"
            )},
            threading.Event(),
        )
        self.assertFalse(isinstance(prepared, dict), prepared)
        assert not isinstance(prepared, dict)

        result, _delta = self.executor.commit_patch(
            "apply_patch", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "success")
        self.assertEqual(
            (self.workspace / "src" / "app.py").read_text(), "print('updated')\n"
        )

    def test_existing_symlink_is_not_treated_as_a_new_file(self) -> None:
        outside = self.workspace / "outside.txt"
        outside.write_text("outside\n", encoding="utf-8")
        (self.workspace / "link.txt").symlink_to(outside)

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "link.txt", "content": "replacement\n"},
            threading.Event(),
        )

        self.assertIsInstance(prepared, dict)
        assert isinstance(prepared, dict)
        self.assertEqual(prepared["code"], "unsupported_file_type")
        self.assertTrue((self.workspace / "link.txt").is_symlink())
        self.assertEqual(outside.read_text(), "outside\n")

    def test_parent_moved_outside_workspace_during_secure_commit_is_not_written(self) -> None:
        subdirectory = self.workspace / "subdir"
        subdirectory.mkdir(exist_ok=True)
        target = subdirectory / "target.txt"
        target.write_text("base\n", encoding="utf-8")
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "subdir/target.txt", "content": "candidate\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)
        moved = self.workspace.parent / f"moved-{self.workspace.name}"

        def move_parent_then_attempt(workspace, source, destination, expected, **kwargs):
            subdirectory.rename(moved)
            from eidos_runtime.sandbox.seatbelt import secure_workspace_move

            return secure_workspace_move(workspace, source, destination, expected, **kwargs)

        try:
            with mock_patch(
                "eidos_runtime.tools.workspace.secure_workspace_move",
                side_effect=move_parent_then_attempt,
            ):
                result = self.executor.commit_file_change(
                    "write_file", prepared, threading.Event()
                )
            self.assertEqual(result["outcome"], "error")
            self.assertFalse(result["sideEffectsMayExist"])
            self.assertEqual((moved / "target.txt").read_text(), "base\n")
        finally:
            if moved.exists():
                moved.rename(subdirectory)

    def test_existing_file_write_never_creates_candidate_temporary_file(self) -> None:
        target = self.workspace / "existing.txt"
        target.write_text("base\n", encoding="utf-8")
        prepared = self.executor.prepare_file_change(
            "write_file", {"path": target.name, "content": "updated\n"}, threading.Event(),
        )
        assert not isinstance(prepared, dict)
        real_open = os.open

        def reject_candidate_creation(path, flags, *args, **kwargs):
            name = os.fsdecode(path)
            if flags & os.O_CREAT and Path(name).name.startswith(".eidos-"):
                raise AssertionError("Existing file writes must not stage temporary candidates")
            return real_open(path, flags, *args, **kwargs)

        with mock_patch("eidos_runtime.tools.workspace.os.open", side_effect=reject_candidate_creation):
            result = self.executor.commit_file_change("write_file", prepared, threading.Event())
        self.assertEqual(result["outcome"], "success")
        self.assertEqual(target.read_text(encoding="utf-8"), "updated\n")

    def test_cancel_after_in_place_write_reports_committed_result(self) -> None:
        target = self.workspace / "committed.txt"
        target.write_text("original\n", encoding="utf-8")
        inode = target.stat().st_ino
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "committed.txt", "content": "committed\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)
        cancel = threading.Event()

        from eidos_runtime.sandbox.seatbelt import secure_workspace_move

        def move_then_cancel(workspace, source, destination, expected, **kwargs):
            moved = secure_workspace_move(workspace, source, destination, expected, **kwargs)
            cancel.set()
            return moved

        with mock_patch(
            "eidos_runtime.tools.workspace.secure_workspace_move",
            side_effect=move_then_cancel,
        ):
            result = self.executor.commit_file_change(
                "write_file", prepared, cancel
            )

        self.assertEqual(result["outcome"], "success")
        self.assertEqual((self.workspace / "committed.txt").read_text(), "committed\n")

        self.assertEqual(target.stat().st_ino, inode)

    def test_control_characters_in_paths_are_rejected(self) -> None:
        result = self.executor.prepare_file_change(
            "write_file",
            {"path": "safe.txt\n+++ b/forged", "content": "content"},
            threading.Event(),
        )

        self.assertIsInstance(result, dict)
        assert isinstance(result, dict)
        self.assertEqual(result["code"], "workspace_boundary_violation")

    def test_post_commit_fsync_failure_reports_possible_side_effect(self) -> None:
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "durability.txt", "content": "committed\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)
        real_fsync = os.fsync
        calls = 0

        def fail_parent_fsync(descriptor):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("fixture fsync failure")
            return real_fsync(descriptor)

        with mock_patch("eidos_runtime.tools.workspace.os.fsync", side_effect=fail_parent_fsync):
            result = self.executor.commit_file_change(
                "write_file", prepared, threading.Event()
            )

        self.assertEqual(result["code"], "file_commit_uncertain")
        self.assertTrue(result["sideEffectsMayExist"])
        self.assertEqual((self.workspace / "durability.txt").read_text(), "committed\n")

    def test_eof_newline_change_has_unambiguous_change_diff(self) -> None:
        target = self.workspace / "newline.txt"
        target.write_text("same", encoding="utf-8")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "newline.txt", "content": "same\n"},
            threading.Event(),
        )

        assert not isinstance(prepared, dict)
        self.assertIn("Eidos EOF newline: before=absent, after=present", prepared.diff)
        self.assertNotIn("-same+same", prepared.diff)

    def test_line_ending_only_change_has_unambiguous_change_diff(self) -> None:
        target = self.workspace / "line-endings.txt"
        target.write_bytes(b"first\r\nsecond\r\n")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "line-endings.txt", "content": "first\nsecond\n"},
            threading.Event(),
        )

        assert not isinstance(prepared, dict)
        self.assertIn(
            "Eidos line endings: before=CRLF:2, after=LF:2",
            prepared.diff,
        )

    def test_file_change_content_with_invisible_control_characters_is_rejected(
        self,
    ) -> None:
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "control.txt", "content": "visible\x00hidden\n"},
            threading.Event(),
        )

        self.assertIsInstance(prepared, dict)
        assert isinstance(prepared, dict)
        self.assertEqual(prepared["code"], "unsupported_text_content")

    def test_hard_linked_file_fails_closed_with_specific_error(self) -> None:
        target = self.workspace / "hardlink.txt"
        alias = self.workspace / "hardlink-alias.txt"
        target.write_text("base\n", encoding="utf-8")
        os.link(target, alias)

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "hardlink.txt", "content": "change\n"},
            threading.Event(),
        )

        self.assertIsInstance(prepared, dict)
        assert isinstance(prepared, dict)
        self.assertEqual(prepared["code"], "unsupported_workspace_hardlink")

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS file metadata")
    def test_extended_attribute_is_preserved_by_in_place_update(self) -> None:
        target = self.workspace / "xattr.txt"
        target.write_text("base\n", encoding="utf-8")
        completed = subprocess.run(
            ["/usr/bin/xattr", "-w", "com.eidos.test", "value", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            self.skipTest(f"xattr fixture unavailable: {completed.stderr.strip()}")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "xattr.txt", "content": "change\n"},
            threading.Event(),
        )

        assert not isinstance(prepared, dict)
        result = self.executor.commit_file_change(
            "write_file", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "success")
        read_back = subprocess.run(
            ["/usr/bin/xattr", "-p", "com.eidos.test", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(read_back.returncode, 0)
        self.assertEqual(read_back.stdout.rstrip("\n"), "value")

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS file metadata")
    def test_apple_provenance_attribute_is_preserved_by_in_place_update(self) -> None:
        target = self.workspace / "provenance.txt"
        target.write_text("base\n", encoding="utf-8")
        completed = subprocess.run(
            [
                "/usr/bin/xattr",
                "-w",
                "com.apple.provenance",
                "provenance-fixture",
                str(target),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            self.skipTest(f"provenance fixture unavailable: {completed.stderr.strip()}")

        before = subprocess.run(
            ["/usr/bin/xattr", "-px", "com.apple.provenance", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        if before.returncode != 0:
            self.skipTest(f"provenance fixture unreadable: {before.stderr.strip()}")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "provenance.txt", "content": "change\n"},
            threading.Event(),
        )

        assert not isinstance(prepared, dict)
        result = self.executor.commit_file_change(
            "write_file", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "success")
        after = subprocess.run(
            ["/usr/bin/xattr", "-px", "com.apple.provenance", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(after.returncode, 0)
        self.assertEqual(after.stdout, before.stdout)

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS file metadata")
    def test_provenance_write_does_not_depend_on_legacy_metadata_copy(self) -> None:
        target = self.workspace / "provenance-copy-fallback.txt"
        target.write_text("base\n", encoding="utf-8")
        completed = subprocess.run(
            [
                "/usr/bin/xattr",
                "-wx",
                "com.apple.provenance",
                "01 02 00 D2 AA 07 DB 38 FD 20 76",
                str(target),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            self.skipTest(f"provenance fixture unavailable: {completed.stderr.strip()}")

        before = subprocess.run(
            ["/usr/bin/xattr", "-px", "com.apple.provenance", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        if before.returncode != 0:
            self.skipTest(f"provenance fixture unreadable: {before.stderr.strip()}")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": target.name, "content": "change\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)

        def reject_legacy_copy(source_fd: int, target_fd: int) -> None:
            raise OSError("simulated provenance copy failure")

        with (
            mock_patch(
                "eidos_runtime.tools.workspace.copy_replace_metadata",
                side_effect=reject_legacy_copy,
                create=True,
            ),
            mock_patch(
                "eidos_runtime.tools.workspace.clone_file_with_metadata",
                side_effect=AssertionError("existing edits must not clone metadata"),
                create=True,
            ),
            mock_patch(
                "eidos_runtime.tools.workspace.copy_file_acl",
                side_effect=AssertionError("existing edits must not copy ACLs"),
                create=True,
            ),
        ):
            result = self.executor.commit_file_change(
                "write_file", prepared, threading.Event()
            )

        self.assertEqual(result["outcome"], "success")
        self.assertEqual(target.read_text(encoding="utf-8"), "change\n")
        after = subprocess.run(
            ["/usr/bin/xattr", "-px", "com.apple.provenance", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(after.returncode, 0)
        self.assertEqual(after.stdout, before.stdout)

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS file metadata")
    def test_access_control_list_denial_preserves_original_file(self) -> None:
        target = self.workspace / "acl.txt"
        target.write_text("base\n", encoding="utf-8")
        completed = subprocess.run(
            ["/bin/chmod", "+a", "everyone deny write", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            self.skipTest(f"ACL fixture unavailable: {completed.stderr.strip()}")

        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "acl.txt", "content": "change\n"},
            threading.Event(),
        )

        assert not isinstance(prepared, dict)
        result = self.executor.commit_file_change(
            "write_file", prepared, threading.Event()
        )

        self.assertEqual(result["outcome"], "error")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertEqual(target.read_text(encoding="utf-8"), "base\n")
        listing = subprocess.run(
            ["/bin/ls", "-le", str(target)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(listing.returncode, 0)
        self.assertIn("group:everyone deny write", listing.stdout)

    def test_in_place_write_rejects_a_precommit_external_edit(self) -> None:
        target = self.workspace / "cas.txt"
        target.write_text("base\n", encoding="utf-8")
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "cas.txt", "content": "candidate\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)
        from eidos_runtime.sandbox.seatbelt import secure_workspace_move

        def edit_then_swap(workspace, source, destination, expected, **kwargs):
            target.write_text("external\n", encoding="utf-8")
            return secure_workspace_move(workspace, source, destination, expected, **kwargs)

        with mock_patch(
            "eidos_runtime.tools.workspace.secure_workspace_move",
            side_effect=edit_then_swap,
        ):
            result = self.executor.commit_file_change(
                "write_file", prepared, threading.Event()
            )

        self.assertEqual(result["code"], "file_version_conflict")
        self.assertFalse(result["sideEffectsMayExist"])
        self.assertEqual(target.read_text(), "external\n")

    def test_helper_conflict_or_failure_never_claims_matching_external_candidate(self) -> None:
        target = self.workspace / "matching-candidate.txt"

        for move_status, expected_code in (
            ("conflict", "file_version_conflict"),
            ("failed", "file_write_failed"),
            ("unavailable", "sandbox_unavailable"),
        ):
            with self.subTest(move_status=move_status):
                target.write_text("base\n", encoding="utf-8")
                prepared = self.executor.prepare_file_change(
                    "write_file",
                    {"path": target.name, "content": "candidate\n"},
                    threading.Event(),
                )
                assert not isinstance(prepared, dict)

                def external_candidate_then_report_status(
                    _workspace, _source, _destination, _expected, **_kwargs
                ):
                    target.write_text("candidate\n", encoding="utf-8")
                    return move_status

                with mock_patch(
                    "eidos_runtime.tools.workspace.secure_workspace_move",
                    side_effect=external_candidate_then_report_status,
                ):
                    result = self.executor.commit_file_change(
                        "write_file", prepared, threading.Event()
                    )

                self.assertEqual(result["outcome"], "error")
                self.assertEqual(result["code"], expected_code)
                self.assertFalse(result["sideEffectsMayExist"])
                self.assertEqual(target.read_text(), "candidate\n")

    def test_uncertain_helper_result_is_never_upgraded_to_success(self) -> None:
        prepared = self.executor.prepare_file_change(
            "write_file",
            {"path": "uncertain.txt", "content": "candidate\n"},
            threading.Event(),
        )
        assert not isinstance(prepared, dict)
        from eidos_runtime.sandbox.seatbelt import secure_workspace_move

        def commit_then_report_uncertain(workspace, source, destination, expected, **kwargs):
            self.assertEqual(
                secure_workspace_move(workspace, source, destination, expected, **kwargs),
                "committed",
            )
            return "uncertain"

        with mock_patch(
            "eidos_runtime.tools.workspace.secure_workspace_move",
            side_effect=commit_then_report_uncertain,
        ):
            result = self.executor.commit_file_change(
                "write_file", prepared, threading.Event()
            )

        self.assertEqual(result["code"], "file_commit_uncertain")
        self.assertTrue(result["sideEffectsMayExist"])


class BlockingModel:
    def __init__(self) -> None:
        self.started = threading.Event()
        self.release = threading.Event()

    def complete(
        self, context, cancel, on_text_delta,
        *, instructions,
        allow_tools=True, tool_definitions=(),
    ):
        self.started.set()
        self.release.wait(timeout=2)
        return ModelResponse(text="Too late")


if __name__ == "__main__":
    unittest.main()
