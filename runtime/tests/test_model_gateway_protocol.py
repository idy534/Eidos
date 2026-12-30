from __future__ import annotations

from contextlib import ExitStack
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest

from eidos_runtime.domain.personalization import PersonalizationPreferences
from eidos_runtime.model.client import ScriptedModel
from eidos_runtime.model.pydantic_ai_client import ModelClientLease
from eidos_runtime.persistence.personalization import PersonalizationRepository
from eidos_runtime.protocol.server import RuntimeServer
from eidos_runtime.sandbox.sensitive import SensitiveScanner


class ModelGatewayProtocolTests(unittest.TestCase):
    def test_title_uses_lightest_reasoning_and_the_runs_reply_language(self) -> None:
        with (
            tempfile.TemporaryDirectory(prefix="eidos-title-rpc-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-title-workspace-") as workspace,
            ExitStack() as resources,
        ):
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True
            server.sensitive = SensitiveScanner()
            server.supervisor.prepare_next = lambda: None  # type: ignore[method-assign]
            title_model = ScriptedModel([], generated_title="Review reasoning levels")
            leases: list[dict[str, object]] = []

            class _RecordingGateway:
                def acquire_lease(self, config, **options):
                    leases.append({"modelId": config.id, **options})
                    return ModelClientLease(
                        title_model, resource_registry=server.supervisor.resources, owner_id=config.id
                    )

            server.model_gateway = _RecordingGateway()  # type: ignore[assignment]
            server.supervisor.start_managed_task = (  # type: ignore[method-assign]
                lambda _kind, target, **_options: target(threading.Event()) or True
            )
            server.handle(request("model/create", {
                "provider": "volcengine", "modelId": "kimi-k3.1-pro", "apiKey": "fixture-key",
            }, "create"))
            PersonalizationRepository(server.store.database).save(
                PersonalizationPreferences.model_validate({"responseLanguage": "en"}), 0
            )

            session = server.store.create_session(workspace)
            server.handle(request("run/start", {
                "sessionId": session["id"], "userInput": "看看推理档位", "modelId": "kimi-k3.1-pro",
                "reasoningSelection": "max",
            }, "start"))

            run_id = messages(output)["start"]["result"]["id"]
            self.assertEqual(server.store.read_model_profile(run_id).reasoning_selection, "max")
            self.assertEqual(leases, [{"modelId": "kimi-k3.1-pro", "reasoning_selection": "low"}])
            self.assertEqual(title_model.title_inputs, ["看看推理档位"])
            self.assertEqual(title_model.title_languages, ["English"])
            self.assertEqual(server.store.read_session(session["id"])["title"], "Review reasoning levels")
            server.store.cancel_run(run_id)

    def test_volcengine_kimi_preset_creates_a_model_and_freezes_reasoning(self) -> None:
        with (
            tempfile.TemporaryDirectory(prefix="eidos-kimi-rpc-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-kimi-workspace-") as workspace,
            ExitStack() as resources,
        ):
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True
            server.sensitive = SensitiveScanner()
            server.supervisor.prepare_next = lambda: None  # type: ignore[method-assign]
            server._schedule_title_generation = lambda *_args: None  # type: ignore[method-assign]

            server.handle(request("model/presets", {}, "presets"))
            server.handle(request("model/create", {
                "provider": "volcengine", "modelId": "kimi-k3.1-pro", "apiKey": "fixture-key",
            }, "create"))
            server.handle(request("model/list", {}, "list"))
            results = messages(output)
            provider = next(p for p in results["presets"]["result"]["providers"] if p["id"] == "volcengine")
            preset = next(m for m in provider["models"] if m["id"] == "kimi-k3.1-pro")
            self.assertEqual(preset["name"], "Kimi K3.1 Pro")
            self.assertTrue(preset["supportsImages"])
            self.assertTrue(preset["supportsToolCall"])
            self.assertEqual(results["create"]["result"]["id"], "kimi-k3.1-pro")
            self.assertEqual(results["list"]["result"]["models"][0]["reasoning"], {
                "defaultSelection": "max", "selections": ["low", "high", "max"],
            })

            session = server.store.create_session(workspace)
            server.handle(request("run/start", {
                "sessionId": session["id"], "userInput": "default", "modelId": "kimi-k3.1-pro",
            }, "default"))
            run_id = messages(output)["default"]["result"]["id"]
            profile = server.store.read_model_profile(run_id)
            self.assertEqual(profile.reasoning_selection, "max")
            self.assertEqual(profile.context_window_tokens, 1_024_000)
            self.assertEqual(profile.max_output_tokens, 131_072)
            self.assertTrue(profile.supports_images)
            self.assertTrue(profile.supports_tools)
            server.store.cancel_run(run_id)

            server.handle(request("run/start", {
                "sessionId": session["id"], "userInput": "low", "modelId": "kimi-k3.1-pro",
                "reasoningSelection": "low",
            }, "low"))
            low_run_id = messages(output)["low"]["result"]["id"]
            self.assertEqual(server.store.read_model_profile(low_run_id).reasoning_selection, "low")
            server.store.cancel_run(low_run_id)

            server.handle(request("run/start", {
                "sessionId": session["id"], "userInput": "off", "modelId": "kimi-k3.1-pro",
                "reasoningSelection": "none",
            }, "off"))
            self.assertEqual(messages(output)["off"]["error"]["data"]["code"], "INVALID_PARAMS")

    def test_model_crud_and_turn_level_switch_use_the_closed_rpc_contract(self) -> None:
        with (
            tempfile.TemporaryDirectory(prefix="eidos-model-rpc-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-model-workspace-") as workspace,
            ExitStack() as resources,
        ):
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True
            server.sensitive = SensitiveScanner()
            server.supervisor.prepare_next = lambda: None  # type: ignore[method-assign]
            server._schedule_title_generation = lambda *_args: None  # type: ignore[method-assign]

            server.handle(request("model/presets", {}, "presets"))
            server.handle(request(
                "model/create",
                {
                    "provider": "deepseek",
                    "modelId": "deepseek-flash",
                    "apiKey": "sk-deepseek-secret-value",
                },
                "create-flash",
            ))
            server.handle(request(
                "model/create",
                {
                    "provider": "minimax",
                    "modelId": "MiniMax-M3",
                    "apiKey": "minimax-secret-value",
                },
                "create-minimax",
            ))
            server.handle(request(
                "model/create",
                {
                    "provider": "kimi",
                    "modelId": "kimi-k2.7-code-highspeed",
                    "apiKey": "kimi-secret-value",
                },
                "create-kimi",
            ))
            server.handle(request(
                "model/create",
                {
                    "provider": "volcengine",
                    "modelId": "deepseek-v4-flash-ga-260731",
                    "apiKey": "volcengine-secret-value",
                },
                "create-volcengine",
            ))
            server.handle(request("model/list", {}, "list"))

            results = messages(output)
            self.assertEqual(
                [provider["id"] for provider in results["presets"]["result"]["providers"]],
                ["deepseek", "minimax", "kimi", "zhipu", "volcengine", "openai", "anthropic", "gemini"],
            )
            self.assertEqual(
                [model["id"] for model in results["list"]["result"]["models"]],
                [
                    "deepseek-flash",
                    "MiniMax-M3",
                    "kimi-k2.7-code-highspeed",
                    "deepseek-v4-flash-ga-260731",
                ],
            )
            self.assertEqual(
                results["list"]["result"]["models"][0]["apiKey"],
                "sk-deepseek-secret-value",
            )

            session = server.store.create_session(workspace)
            server.handle(request(
                "run/start",
                {"sessionId": session["id"], "userInput": "missing model"},
                "run-missing-model",
            ))
            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "legacy selector",
                    "modelId": "deepseek-flash",
                    "profileId": "legacy-profile",
                },
                "run-profile-id",
            ))
            invalid_runs = messages(output)
            self.assertEqual(invalid_runs["run-missing-model"]["error"]["code"], -32602)
            self.assertEqual(invalid_runs["run-profile-id"]["error"]["code"], -32602)
            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "first turn",
                    "modelId": "deepseek-flash",
                },
                "run-one",
            ))
            first = messages(output)["run-one"]["result"]
            server.store.cancel_run(first["id"])

            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "second turn",
                    "modelId": "MiniMax-M3",
                },
                "run-two",
            ))
            second = messages(output)["run-two"]["result"]
            self.assertEqual(first["modelId"], "deepseek-flash")
            self.assertEqual(second["modelId"], "MiniMax-M3")
            self.assertNotIn("profileId", first)
            self.assertNotIn("profileId", second)

            server.handle(request(
                "model/update",
                {
                    "id": "MiniMax-M3",
                    "provider": "kimi",
                    "modelId": "kimi-k3",
                    "apiKey": "",
                },
                "update",
            ))
            self.assertEqual(messages(output)["update"]["result"]["id"], "kimi-k3")
            self.assertEqual(
                server._frozen_model_configs[second["id"]].id,
                "MiniMax-M3",
            )
            self.assertEqual(
                server._frozen_model_configs[second["id"]].api_key,
                "minimax-secret-value",
            )

            server.handle(request(
                "model/delete", {"id": "kimi-k3"}, "delete"
            ))
            self.assertEqual(
                messages(output)["delete"]["result"], {"deletedModelId": "kimi-k3"}
            )

    def test_model_reorder_rpc_updates_list_order_and_rejects_incomplete_ids(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eidos-model-reorder-") as data, ExitStack() as resources:
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True

            server.handle(request(
                "model/create",
                {"provider": "deepseek", "modelId": "deepseek-flash", "apiKey": "key-1"},
                "create-1",
            ))
            server.handle(request(
                "model/create",
                {"provider": "kimi", "modelId": "kimi-k3", "apiKey": "key-2"},
                "create-2",
            ))
            server.handle(request(
                "model/reorder",
                {"modelIds": ["kimi-k3", "deepseek-flash"]},
                "reorder-ok",
            ))
            reordered = messages(output)["reorder-ok"]["result"]
            self.assertEqual([m["id"] for m in reordered["models"]], ["kimi-k3", "deepseek-flash"])
            self.assertEqual(reordered["defaultModelId"], "kimi-k3")

            server.handle(request("model/list", {}, "list-after"))
            listed = messages(output)["list-after"]["result"]
            self.assertEqual([m["id"] for m in listed["models"]], ["kimi-k3", "deepseek-flash"])
            self.assertEqual(listed["defaultModelId"], "kimi-k3")

            server.handle(request(
                "model/reorder",
                {"modelIds": ["kimi-k3"]},
                "reorder-bad",
            ))
            self.assertIn("error", messages(output)["reorder-bad"])

    def test_deepseek_flash_preset_enables_image_runs_while_keeping_saved_override(self) -> None:
        import io as stdlib_io
        from PIL import Image
        from eidos_runtime.tools.view_image import ViewImageRootAuthority, view_image_entry

        def write_png(directory: Path, name: str) -> Path:
            buffer = stdlib_io.BytesIO()
            Image.new("RGBA", (2, 2), (10, 20, 30, 255)).save(buffer, format="PNG")
            path = directory / name
            path.write_bytes(buffer.getvalue())
            return path

        with (
            tempfile.TemporaryDirectory(prefix="eidos-deepseek-vision-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-deepseek-workspace-") as workspace,
            ExitStack() as resources,
        ):
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True
            server.sensitive = SensitiveScanner()
            server.supervisor.prepare_next = lambda: None  # type: ignore[method-assign]
            server._schedule_title_generation = lambda *_args: None  # type: ignore[method-assign]

            server.handle(request("model/presets", {}, "presets"))
            server.handle(request(
                "model/create",
                {"provider": "deepseek", "modelId": "deepseek-flash", "apiKey": "sk-deepseek-vision"},
                "create",
            ))
            server.handle(request("model/list", {}, "list"))
            session = server.store.create_session(workspace)
            image_path = write_png(Path(workspace), "upload.png")
            server.handle(request(
                "input/prepare",
                {"sessionId": session["id"], "kind": "image", "source": str(image_path)},
                "prepare-image",
            ))
            results = messages(output)
            deepseek = next(p for p in results["presets"]["result"]["providers"] if p["id"] == "deepseek")
            preset = next(m for m in deepseek["models"] if m["id"] == "deepseek-flash")
            self.assertTrue(preset["supportsImages"])
            listed = results["list"]["result"]["models"][0]
            self.assertTrue(listed["supportsImages"])
            self.assertEqual(listed["inputModalities"], ["text", "image"])

            ref_id = results["prepare-image"]["result"]["reference"]["id"]
            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "Describe this screenshot.",
                    "modelId": "deepseek-flash",
                    "references": [ref_id],
                },
                "start-image",
            ))
            start_result = messages(output)["start-image"]["result"]
            profile = server.store.read_model_profile(start_result["id"])
            self.assertTrue(profile.supports_images)
            self.assertEqual(profile.reasoning_selection, "high")
            self.assertIsNotNone(view_image_entry(
                supports_images=profile.supports_images,
                authority=ViewImageRootAuthority(Path(workspace).resolve()),
            ))
            server.store.cancel_run(start_result["id"])

        with (
            tempfile.TemporaryDirectory(prefix="eidos-deepseek-override-") as data,
            tempfile.TemporaryDirectory(prefix="eidos-deepseek-override-ws-") as workspace,
            ExitStack() as resources,
        ):
            models_path = Path(data) / "models.json"
            models_path.write_text(json.dumps([{
                "id": "deepseek-flash",
                "name": "DeepSeek Flash Text Only",
                "vendor": "DeepSeek",
                "url": "https://api.deepseek.com/chat/completions",
                "apiKey": "sk-deepseek-override",
                "supportsToolCall": True,
                "supportsImages": False,
                "supportsReasoning": True,
                "reasoning": {"defaultSelection": "high", "selections": ["none", "low", "high", "max"]},
            }]), encoding="utf-8")
            models_path.chmod(0o600)

            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True
            server.sensitive = SensitiveScanner()
            server.supervisor.prepare_next = lambda: None  # type: ignore[method-assign]
            server._schedule_title_generation = lambda *_args: None  # type: ignore[method-assign]

            server.handle(request("model/list", {}, "list"))
            session = server.store.create_session(workspace)
            image_path = write_png(Path(workspace), "upload.png")
            server.handle(request(
                "input/prepare",
                {"sessionId": session["id"], "kind": "image", "source": str(image_path)},
                "prepare-image",
            ))
            results = messages(output)
            listed = results["list"]["result"]["models"][0]
            self.assertFalse(listed["supportsImages"])
            self.assertEqual(listed["inputModalities"], ["text"])

            ref_id = results["prepare-image"]["result"]["reference"]["id"]
            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "Describe this screenshot.",
                    "modelId": "deepseek-flash",
                    "references": [ref_id],
                },
                "reject-image",
            ))
            self.assertEqual(messages(output)["reject-image"]["error"]["data"]["code"], "INVALID_PARAMS")

            server.handle(request(
                "run/start",
                {
                    "sessionId": session["id"],
                    "userInput": "Read README.md",
                    "modelId": "deepseek-flash",
                },
                "start-text",
            ))
            text_run_id = messages(output)["start-text"]["result"]["id"]
            text_profile = server.store.read_model_profile(text_run_id)
            self.assertFalse(text_profile.supports_images)
            self.assertIsNone(view_image_entry(
                supports_images=text_profile.supports_images,
                authority=ViewImageRootAuthority(Path(workspace).resolve()),
            ))
            server.store.cancel_run(text_run_id)

    def test_removed_profile_and_configure_methods_are_not_registered(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eidos-model-rpc-") as data, ExitStack() as resources:
            output = io.StringIO()
            server = RuntimeServer(output, Path(data))
            resources.callback(server.close)
            server.store.initialize()
            server.model_config.initialize()
            server.initialized = True

            for index, method in enumerate((
                "model/status",
                "model/configure",
                "model_profile/list",
                "model_profile/create",
                "model_profile/update",
                "model_profile/delete",
                "model_profile/list_presets",
            )):
                server.handle(request(method, {}, f"removed-{index}"))

            results = messages(output)
            self.assertTrue(all(
                results[f"removed-{index}"]["error"]["code"] == -32601
                for index in range(7)
            ))


def request(method: str, params: dict[str, object], suffix: str) -> dict[str, object]:
    return {
        "jsonrpc": "2.0",
        "id": f"client-{suffix}",
        "method": method,
        "params": params,
    }


def messages(output: io.StringIO) -> dict[str, dict[str, object]]:
    return {
        message["id"].removeprefix("client-"): message
        for line in output.getvalue().splitlines()
        if (message := json.loads(line)).get("id")
    }


if __name__ == "__main__":
    unittest.main()
