from __future__ import annotations

from pathlib import Path
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from eidos_runtime.sandbox import sensitive  # noqa: E402
from eidos_runtime.sandbox.sensitive import (  # noqa: E402
    SensitiveContentDenied,
    SensitiveScanError,
    SensitiveScanner,
    StreamingSensitiveScanner,
)
from eidos_runtime.model.client import ModelResponse, ScriptedModel  # noqa: E402
from eidos_runtime.sandbox.seatbelt import SeatbeltSelfTestResult  # noqa: E402
from eidos_runtime.protocol.server import RuntimeServer  # noqa: E402


class SensitiveScannerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.scanner = SensitiveScanner()

    def test_deny_redact_and_audit_actions_are_deterministic(self) -> None:
        with self.assertRaises(SensitiveContentDenied) as denied:
            self.scanner.scan_text("key=sk-abcdefghijklmnop")
        self.assertEqual(denied.exception.rule_id, "api_credential")
        redacted = self.scanner.scan_text("password=hunter2 email me@example.com")
        self.assertEqual(
            redacted.text,
            "[REDACTED:secret_assignment] email me@example.com",
        )
        self.assertEqual(redacted.audited_rule_ids, ["email_address"])

    def test_presentation_redaction_is_best_effort_without_changing_strict_scan(self) -> None:
        secret = "Bearer abcdefghijklmnop AKIAABCDEFGHIJKLMNOP token=supersecret"

        displayed = self.scanner.redact_for_presentation(secret).text

        self.assertNotIn(secret, displayed)
        self.assertIn("[REDACTED:bearer_token]", displayed)
        self.assertIn("[REDACTED:aws_access_key_id]", displayed)
        self.assertIn("[REDACTED:secret_assignment]", displayed)
        with self.assertRaises(SensitiveContentDenied):
            self.scanner.scan_text("sk-abcdefghijklmnop")

    def test_tool_output_credentials_are_replaced_in_place(self) -> None:
        from eidos_runtime.runtime.errors import safe_tool_result
        from eidos_runtime.tools.contracts import McpResultData

        secret = "sk-proj-abc123def456ghi789jkl012mno345pqr678"
        result = {"outcome": "success", "code": "ok", "summary": "MCP tool completed", "data": {
            "isError": False,
            "text": "password: hunter2 (rotated after the outage)",
            "structuredContent": {"apiKey": secret, "notes": "Root cause was a stale DNS entry.",
                                  "contact": "ops@example.com"},
        }}

        safe = safe_tool_result(self.scanner, "mcp__claw__config_get_integration", result, data_model=McpResultData)

        self.assertEqual(safe["outcome"], "success")
        self.assertEqual(safe["data"]["structuredContent"]["apiKey"], "[REDACTED:api_credential]")
        self.assertEqual(safe["data"]["structuredContent"]["notes"], "Root cause was a stale DNS entry.")
        self.assertEqual(safe["data"]["structuredContent"]["contact"], "ops@example.com")
        self.assertEqual(safe["data"]["text"], "[REDACTED:secret_assignment] (rotated after the outage)")
        self.assertFalse(safe["sideEffectsMayExist"])
        self.assertNotIn(secret, json.dumps(safe))
        self.assertNotIn("hunter2", json.dumps(safe))

    def test_tool_output_with_a_private_key_is_withheld_whole(self) -> None:
        from eidos_runtime.runtime.errors import safe_tool_result
        from eidos_runtime.tools.contracts import McpResultData

        result = {"outcome": "success", "code": "ok", "summary": "MCP tool completed", "data": {
            "isError": False,
            "text": "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
        }}

        safe = safe_tool_result(self.scanner, "mcp__claw__files_read", result, data_model=McpResultData)

        self.assertEqual(safe["code"], "sensitive_content_rejected")
        self.assertNotIn("b3BlbnNzaC1rZXktdjEAAAAA", json.dumps(safe))

    def test_redaction_that_breaks_the_result_contract_withholds_the_output(self) -> None:
        from typing import ClassVar

        from pydantic import Field

        from eidos_runtime.runtime.errors import safe_tool_result
        from eidos_runtime.tools.contracts import StrictToolModel

        class TokenData(StrictToolModel):
            SUCCESS_REQUIRED: ClassVar[tuple[str, ...]] = ("token",)
            token: str | None = Field(default=None, pattern=r"^sk-[a-z0-9]+$")

        result = {"outcome": "success", "code": "ok", "summary": "done", "data": {"token": "sk-abcdefghijklmnop0"}}

        safe = safe_tool_result(self.scanner, "mcp__claw__token", result, data_model=TokenData)

        self.assertEqual(safe["code"], "sensitive_content_rejected")
        self.assertNotIn("sk-abcdefghijklmnop0", json.dumps(safe))

    def test_clean_tool_output_is_unchanged_and_input_still_rejects_credentials(self) -> None:
        from eidos_runtime.runtime.errors import safe_tool_result
        from eidos_runtime.tools.contracts import McpResultData

        clean = {"outcome": "success", "code": "ok", "summary": "done", "data": {"isError": False, "text": "nothing secret"}}

        safe = safe_tool_result(self.scanner, "mcp__claw__x", clean, data_model=McpResultData)

        self.assertEqual(safe["data"], {"isError": False, "text": "nothing secret"})
        with self.assertRaises(SensitiveContentDenied):
            self.scanner.scan_json({"query": "sk-abcdefghijklmnop"})

    def test_cross_chunk_secret_is_never_released(self) -> None:
        released: list[str] = []
        stream = StreamingSensitiveScanner(self.scanner, released.append)
        stream.feed("credential sk-abcdefgh")
        self.assertEqual(released, [])
        with self.assertRaises(SensitiveContentDenied):
            stream.feed("ijklmnop\n")
        self.assertEqual(released, [])

        redacted: list[str] = []
        assignment = StreamingSensitiveScanner(self.scanner, redacted.append)
        assignment.feed("password:\n")
        self.assertEqual(redacted, [])
        assignment.feed("hunter2\n")
        self.assertEqual(redacted, ["[REDACTED:secret_assignment]\n"])

    def test_invalid_rule_resource_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eidos-rules-") as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text("{}", encoding="utf-8")
            with (
                patch.object(sensitive.local_files, "trusted_asset", return_value=True),
                self.assertRaises(SensitiveScanError),
            ):
                SensitiveScanner(rules)

    @unittest.skipIf(sys.platform == "win32", "POSIX rule file permissions")
    def test_group_writable_rule_resource_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eidos-rules-") as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text('{"version":1,"rules":[]}', encoding="utf-8")
            rules.chmod(0o666)
            with self.assertRaises(SensitiveScanError):
                SensitiveScanner(rules)

    @unittest.skipUnless(sys.platform == "win32", "Windows built-in rule integrity")
    def test_builtin_rules_verify_contents_with_inherited_windows_permissions(self) -> None:
        builtin_rules = Path(sensitive.__file__).with_name("sensitive_rules.json")
        with tempfile.TemporaryDirectory(prefix="eidos-rules-") as directory:
            rules = Path(directory) / builtin_rules.name
            rules.write_text(builtin_rules.read_text(encoding="utf-8"), encoding="utf-8", newline="\r\n")
            with (
                patch.object(sensitive, "__file__", str(rules.with_suffix(".py"))),
                patch.object(sensitive.local_files, "trusted_asset", return_value=False),
            ):
                with self.assertRaises(SensitiveContentDenied):
                    SensitiveScanner().scan_text("sk-abcdefghijklmnop")
                with self.assertRaises(SensitiveScanError):
                    SensitiveScanner(rules)
                rules.write_bytes(b'{"version":1,"rules":[]}')
                with self.assertRaises(SensitiveScanError):
                    SensitiveScanner()

    def test_rejected_run_uses_no_operation_or_persistent_fact(self) -> None:
        with (
            tempfile.TemporaryDirectory(prefix="eidos-sensitive-data-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-sensitive-workspace-") as workspace,
        ):
            output = io.StringIO()
            model = ScriptedModel([ModelResponse(text="unused")])
            server = RuntimeServer(output, Path(data), model)
            with patch(
                "eidos_runtime.protocol.server.run_seatbelt_self_test",
                return_value=SeatbeltSelfTestResult(False, (), ("test",)),
            ):
                server.handle({
                    "jsonrpc": "2.0", "id": "client-init", "method": "initialize",
                    "params": {"client": {"name": "test", "version": "1"}, "protocolVersion": 1},
                })
            session = server.store.create_session(workspace)
            operation_id = "8a4f2ce1-84fe-49d8-8acd-6f73bab2c7d1"
            secret = "sk-abcdefghijklmnop"
            server.handle({
                "jsonrpc": "2.0", "id": "client-run", "method": "run/start",
                "params": {"sessionId": session["id"], "userInput": secret,
                           "modelId": "deepseek-v4-flash",
                           "operationId": operation_id},
            })
            messages = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(
                messages[-1]["error"]["data"]["code"],
                "SENSITIVE_CONTENT_REJECTED",
            )
            database = Path(data) / "state.sqlite"
            connection = sqlite3.connect(database)
            try:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM runs").fetchone()[0], 0)
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM operations").fetchone()[0], 0)
            finally:
                connection.close()
            self.assertNotIn(secret.encode(), database.read_bytes())
            self.assertEqual(model.contexts, [])
            server.close()


if __name__ == "__main__":
    unittest.main()
