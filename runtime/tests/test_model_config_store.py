from __future__ import annotations

import json
from pathlib import Path
import stat

import pytest

from eidos_runtime.model.config import (
    MODEL_CATALOG,
    ModelConfigError,
    ModelConfigStore,
    model_presets,
)


def _store(tmp_path: Path) -> ModelConfigStore:
    data = tmp_path / "data"
    data.mkdir(mode=0o700)
    store = ModelConfigStore(data)
    store.initialize()
    return store


def test_model_presets_only_expose_the_supported_catalog() -> None:
    presets = model_presets()

    assert [provider["id"] for provider in presets["providers"]] == [
        "deepseek",
        "minimax",
        "kimi",
        "zhipu",
        "volcengine",
        "openai",
        "anthropic",
        "gemini",
    ]
    assert [
        model["id"]
        for provider in presets["providers"]
        for model in provider["models"]
    ] == [
        "deepseek-flash",
        "MiniMax-M4",
        "MiniMax-M3",
        "kimi-k3",
        "kimi-k2.7-code-highspeed",
        "glm-5.4",
        "deepseek-v4.1-flash",
        "deepseek-v4-pro-ga-260813",
        "deepseek-v4-flash-ga-260731",
        "volcengine-glm-5.4",
        "glm-5.3",
        "glm-5.3-flash",
        "kimi-k3.1-pro",
        "minimax-m4",
        "minimax-m3",
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6-luna",
        "claude-fable-5-2",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-4-hydrogen",
    ]
    assert all(
        model["url"].endswith(("/chat/completions", "/responses", "/v1/messages"))
        for provider in presets["providers"]
        for model in provider["models"]
    )


def test_model_catalog_declares_each_model_reasoning_choices_and_default() -> None:
    presets = model_presets()
    models = {
        model["id"]: model
        for provider in presets["providers"]
        for model in provider["models"]
    }
    expected = {
        "deepseek-flash": (True, "high", ["none", "low", "high", "max"]),
        "MiniMax-M4": (True, "max", ["low", "medium", "high", "xhigh", "max"]),
        "MiniMax-M3": (True, "thinking", ["none", "thinking"]),
        "kimi-k3": (True, "max", ["low", "high", "max"]),
        "kimi-k2.7-code-highspeed": (True, None, None),
        "glm-5.4": (True, "max", ["low", "high", "max"]),
        "deepseek-v4.1-flash": (True, "high", ["none", "low", "medium", "high", "max"]),
        "deepseek-v4-pro-ga-260813": (True, "high", ["none", "low", "high", "max"]),
        "deepseek-v4-flash-ga-260731": (True, "high", ["none", "low", "high", "max"]),
        "volcengine-glm-5.4": (True, "max", ["low", "high", "max"]),
        "glm-5.3": (True, None, None),
        "glm-5.3-flash": (True, "max", ["low", "high", "max"]),
        "kimi-k3.1-pro": (True, "max", ["low", "high", "max"]),
        "minimax-m4": (True, "max", ["low", "medium", "high", "xhigh", "max"]),
        "minimax-m3": (False, None, None),
        "gpt-6.3-astra": (True, "high", ["low", "medium", "high", "xhigh", "max"]),
        "gpt-6.2-astra": (True, "high", ["low", "medium", "high", "xhigh", "max"]),
        "gpt-6.2-sol": (True, "medium", ["low", "medium", "high", "xhigh", "max"]),
        "gpt-6-luna": (True, "medium", ["none", "low", "medium", "high", "xhigh", "max"]),
        "claude-fable-5-2": (True, "high", ["low", "medium", "high", "xhigh", "max"]),
        "claude-opus-5-5": (True, "medium", ["low", "medium", "high", "xhigh", "max"]),
        "claude-sonnet-5-5": (True, "high", ["low", "medium", "high", "xhigh", "max"]),
        "claude-haiku-5-5": (True, "medium", ["low", "medium", "high", "xhigh", "max"]),
        "gemini-4-carbon": (True, "medium", ["low", "medium", "high"]),
        "gemini-4-neon": (True, "high", ["low", "medium", "high", "xhigh"]),
        "gemini-4-hydrogen": (True, "high", ["low", "medium", "high", "xhigh"]),
    }

    assert set(models) == set(expected)
    for model_id, (supports_reasoning, default, selections) in expected.items():
        model = models[model_id]
        assert model["supportsReasoning"] is supports_reasoning
        if default is None:
            assert model["reasoning"] is None
            continue
        assert model["reasoning"] == {
            "defaultSelection": default,
            "selections": selections,
        }


@pytest.mark.parametrize(
    ("legacy_id", "legacy_name"),
    [
        ("deepseek-v4-flash", "DeepSeek-V4 Flash"),
        ("deepseek-v4-pro", "DeepSeek-V4 Pro"),
    ],
)
def test_legacy_deepseek_model_id_is_migrated_to_the_current_id(
    tmp_path: Path,
    legacy_id: str,
    legacy_name: str,
) -> None:
    store = _store(tmp_path)
    store.path.write_text(
        json.dumps([
            {
                "id": legacy_id,
                "name": legacy_name,
                "vendor": "DeepSeek",
                "url": "https://api.deepseek.com/chat/completions",
                "apiKey": "sk-deepseek-secret-value",
                "supportsToolCall": True,
                "supportsImages": False,
                "supportsReasoning": True,
                "reasoning": {
                    "defaultEffort": "high",
                    "supportedEfforts": ["high", "max"],
                },
            }
        ]),
        encoding="utf-8",
    )
    store.path.chmod(0o600)

    store.initialize()

    assert [model.id for model in store.list()] == ["deepseek-flash"]
    migrated = store.get(legacy_id)
    assert migrated is not None
    assert migrated.id == "deepseek-flash"
    assert migrated.api_key == "sk-deepseek-secret-value"
    assert migrated.supports_images is False
    assert MODEL_CATALOG.profile(migrated.id, config=migrated).supports_images is False
    assert MODEL_CATALOG.input_modalities_for(migrated.id, config=migrated) == ("text",)
    assert migrated.reasoning is not None
    assert migrated.reasoning.default_selection == "high"
    assert migrated.reasoning.selections == ("high", "max")
    persisted = json.loads(store.path.read_text(encoding="utf-8"))[0]
    assert persisted["id"] == "deepseek-flash"
    assert persisted["supportsImages"] is False


@pytest.mark.parametrize(
    ("default_key", "supported_key"),
    [
        ("defaultEffort", "supportedEfforts"),
        ("default_effort", "supported_efforts"),
    ],
)
def test_old_models_json_reasoning_metadata_is_preserved_with_api_key(
    tmp_path: Path,
    default_key: str,
    supported_key: str,
) -> None:
    store = _store(tmp_path)
    store.path.write_text(
        json.dumps([
            {
                "id": "MiniMax-M3",
                "name": "MiniMax M3",
                "vendor": "MiniMax",
                "url": "https://api.minimaxi.com/v1/chat/completions",
                "apiKey": "minimax-secret-value",
                "supportsToolCall": True,
                "supportsImages": False,
                "supportsReasoning": True,
                "reasoning": {
                    default_key: "high",
                    supported_key: ["high", "max"],
                },
            }
        ]),
        encoding="utf-8",
    )
    store.path.chmod(0o600)

    store.initialize()

    model = store.get("MiniMax-M3")
    assert model is not None
    assert model.api_key == "minimax-secret-value"
    assert model.reasoning is not None
    assert model.reasoning.default_selection == "high"
    assert model.reasoning.selections == ("high", "max")
    persisted = json.loads(store.path.read_text(encoding="utf-8"))[0]
    assert persisted["apiKey"] == "minimax-secret-value"
    assert persisted["reasoning"] == {
        default_key: "high",
        supported_key: ["high", "max"],
    }
    assert "reasoningSelection" not in persisted


def test_astra_versions_are_saved_and_selected_independently(tmp_path: Path) -> None:
    store = _store(tmp_path)
    previous = store.create(provider_id="openai", model_id="gpt-6.2-astra", api_key="sk-62")
    store.initialize()
    assert store.get("gpt-6.2-astra") == previous
    assert store.get("gpt-6.3-astra") is None

    current = store.create(provider_id="openai", model_id="gpt-6.3-astra", api_key="sk-63")
    store.initialize()
    assert store.list() == [previous, current]
    assert [(model.id, model.name) for model in store.public_list()] == [
        ("gpt-6.2-astra", "GPT-6.2 Astra"),
        ("gpt-6.3-astra", "GPT-6.3 Astra"),
    ]
    assert current.url == "https://api.openai.com/v1/responses"
    assert current.supports_images and current.supports_tool_call
    assert MODEL_CATALOG.profile(current.id).context_window_tokens == 1_050_000
    store.delete("gpt-6.3-astra")
    assert store.list() == [previous]


def test_removed_volcengine_glm_52_config_migrates_to_glm_53(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.path.write_text(
        json.dumps([
            {
                "id": "glm-5-2-260617",
                "name": "GLM 5.2",
                "vendor": "Volcengine",
                "url": "https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions",
                "apiKey": "volcengine-secret-value",
                "supportsToolCall": True,
                "supportsImages": False,
                "supportsReasoning": False,
            }
        ]),
        encoding="utf-8",
    )
    store.path.chmod(0o600)

    store.initialize()

    models = store.list()
    assert [(model.id, model.name, model.api_key) for model in models] == [
        ("glm-5.3", "GLM 5.2", "volcengine-secret-value")
    ]
    assert json.loads(store.path.read_text(encoding="utf-8"))[0]["id"] == "glm-5.3"


def test_glm_52_migration_conflict_preserves_both_saved_models(tmp_path: Path) -> None:
    store = _store(tmp_path)
    common = {
        "vendor": "Volcengine",
        "url": "https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions",
        "apiKey": "volcengine-secret-value",
        "supportsToolCall": True,
        "supportsImages": False,
        "supportsReasoning": False,
    }
    payload = json.dumps([
        {**common, "id": "glm-5-2-260617", "name": "GLM 5.2"},
        {**common, "id": "glm-5.3", "name": "GLM 5.3"},
    ])
    store.path.write_text(payload, encoding="utf-8")
    store.path.chmod(0o600)

    with pytest.raises(ModelConfigError, match="migration conflict"):
        store.initialize()

    assert store.path.read_text(encoding="utf-8") == payload


def test_volcengine_agent_plan_catalog_uses_the_documented_endpoint_and_limits() -> None:
    presets = model_presets()
    provider = next(item for item in presets["providers"] if item["id"] == "volcengine")
    assert provider["name"] == "火山引擎 / Volcengine"
    assert [model["id"] for model in provider["models"]] == [
        "deepseek-v4.1-flash",
        "deepseek-v4-pro-ga-260813",
        "deepseek-v4-flash-ga-260731",
        "volcengine-glm-5.4",
        "glm-5.3",
        "glm-5.3-flash",
        "kimi-k3.1-pro",
        "minimax-m4",
        "minimax-m3",
    ]
    assert all(
        model["url"] == "https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions"
        for model in provider["models"]
    )

    expected_limits = {
        "deepseek-v4.1-flash": (1_048_576, 131_072),
        "deepseek-v4-pro-ga-260813": (1_048_576, 131_072),
        "deepseek-v4-flash-ga-260731": (1_048_576, 393_216),
        "volcengine-glm-5.4": (1_048_576, 131_072),
        "glm-5.3": (1_048_576, 131_072),
        "glm-5.3-flash": (1_048_576, 131_072),
        "kimi-k3.1-pro": (1_024_000, 131_072),
        "minimax-m4": (1_000_000, 131_072),
        "minimax-m3": (524_288, 131_072),
    }
    for model_id, (context_window, max_output) in expected_limits.items():
        profile = MODEL_CATALOG.profile(model_id)
        assert profile.context_window_tokens == context_window
        assert profile.max_output_tokens == max_output

    v4_1_flash = next(model for model in provider["models"] if model["id"] == "deepseek-v4.1-flash")
    glm_54 = next(model for model in provider["models"] if model["id"] == "volcengine-glm-5.4")
    glm = next(model for model in provider["models"] if model["id"] == "glm-5.3")
    glm_flash = next(
        model for model in provider["models"] if model["id"] == "glm-5.3-flash"
    )
    kimi = next(model for model in provider["models"] if model["id"] == "kimi-k3.1-pro")
    minimax_m4 = next(model for model in provider["models"] if model["id"] == "minimax-m4")
    minimax = next(model for model in provider["models"] if model["id"] == "minimax-m3")
    assert v4_1_flash["supportsImages"] is True
    assert glm_54["supportsImages"] is True
    assert glm_54["name"] == "GLM 5.4"
    assert MODEL_CATALOG.profile("volcengine-glm-5.4").remote_model_id == "glm-5.4"
    assert glm["supportsImages"] is False
    assert glm_flash["supportsImages"] is True
    assert kimi["supportsImages"] is True
    assert kimi["supportsToolCall"] is True
    assert minimax_m4["supportsImages"] is True
    assert minimax_m4["supportsReasoning"] is True
    assert minimax["supportsImages"] is True


def test_zhipu_and_minimax_m4_presets_coexist_with_volcengine_variants(tmp_path: Path) -> None:
    presets = model_presets()
    zhipu = next(item for item in presets["providers"] if item["id"] == "zhipu")
    assert zhipu["name"] == "智谱 / Zhipu"
    assert [model["id"] for model in zhipu["models"]] == ["glm-5.4"]
    assert zhipu["models"][0]["url"] == "https://open.bigmodel.cn/api/paas/v4/chat/completions"
    assert zhipu["models"][0]["supportsImages"] is True
    assert MODEL_CATALOG.profile("glm-5.4").context_window_tokens == 1_000_000
    assert MODEL_CATALOG.profile("glm-5.4").max_output_tokens == 131_072
    assert MODEL_CATALOG.profile("glm-5.4").remote_model_id is None

    assert MODEL_CATALOG.profile("MiniMax-M4").context_window_tokens == 1_000_000
    assert MODEL_CATALOG.profile("MiniMax-M4").max_output_tokens == 131_072

    store = _store(tmp_path)
    zhipu_saved = store.create(provider_id="zhipu", model_id="glm-5.4", api_key="zhipu-secret")
    volc_glm = store.create(provider_id="volcengine", model_id="volcengine-glm-5.4", api_key="volc-secret")
    minimax_m4 = store.create(provider_id="minimax", model_id="MiniMax-M4", api_key="minimax-secret")
    volc_m4 = store.create(provider_id="volcengine", model_id="minimax-m4", api_key="volc-secret")
    assert [model.id for model in store.list()] == [
        "glm-5.4",
        "volcengine-glm-5.4",
        "MiniMax-M4",
        "minimax-m4",
    ]
    assert zhipu_saved.vendor == "Zhipu"
    assert volc_glm.vendor == "Volcengine"
    assert minimax_m4.vendor == "MiniMax"
    assert volc_m4.vendor == "Volcengine"
    volc_snapshot = MODEL_CATALOG.profile(volc_glm.id).snapshot(volc_glm, reasoning_selection="max")
    assert volc_snapshot.model_id == "volcengine-glm-5.4"
    assert volc_snapshot.remote_model_id == "glm-5.4"


def test_missing_models_file_lists_an_empty_array(tmp_path: Path) -> None:
    store = _store(tmp_path)

    assert store.list() == []
    assert store.path == (tmp_path / "data" / "models.json").resolve()
    assert not store.path.exists()


def test_create_update_delete_round_trip_uses_the_documented_json_array(
    tmp_path: Path,
) -> None:
    store = _store(tmp_path)

    created = store.create(
        provider_id="deepseek",
        model_id="deepseek-flash",
        api_key="sk-deepseek-secret-value",
    )

    assert created.id == "deepseek-flash"
    assert created.name == "DeepSeek-V4.1 Flash"
    assert created.vendor == "DeepSeek"
    assert created.url == "https://api.deepseek.com/chat/completions"
    assert created.supports_tool_call is True
    assert created.supports_images is True
    assert created.supports_reasoning is True
    assert created.reasoning is not None
    assert created.reasoning.default_selection == "high"
    assert created.reasoning.selections == ("none", "low", "high", "max")

    public_created = store.public_list()[0]
    assert public_created.supports_images is True
    assert public_created.input_modalities == ("text", "image")

    payload = json.loads(store.path.read_text(encoding="utf-8"))
    assert payload == [
        {
            "id": "deepseek-flash",
            "name": "DeepSeek-V4.1 Flash",
            "vendor": "DeepSeek",
            "url": "https://api.deepseek.com/chat/completions",
            "apiKey": "sk-deepseek-secret-value",
            "supportsToolCall": True,
            "supportsImages": True,
            "supportsReasoning": True,
            "reasoning": {
                "defaultSelection": "high",
                "selections": ["none", "low", "high", "max"],
            },
        }
    ]
    assert stat.S_IMODE(store.path.stat().st_mode) == 0o600

    unchanged_key = store.update(
        "deepseek-v4-flash",
        provider_id="deepseek",
        model_id="deepseek-v4-flash",
        api_key=None,
    )
    assert unchanged_key.id == "deepseek-flash"
    assert unchanged_key.api_key == "sk-deepseek-secret-value"
    assert store.get("deepseek-v4-flash") == unchanged_key

    deleted = store.delete("deepseek-v4-pro")
    assert deleted.id == "deepseek-flash"
    assert store.list() == []
    assert json.loads(store.path.read_text(encoding="utf-8")) == []


def test_duplicate_or_unknown_model_ids_are_rejected_without_changing_the_file(
    tmp_path: Path,
) -> None:
    store = _store(tmp_path)
    store.create(
        provider_id="minimax",
        model_id="MiniMax-M3",
        api_key="minimax-secret-value",
    )
    before = store.path.read_bytes()

    with pytest.raises(ModelConfigError, match="already exists"):
        store.create(
            provider_id="minimax",
            model_id="MiniMax-M3",
            api_key="another-secret-value",
        )
    for legacy_provider, legacy_model in (
        ("openai", "gpt-5"),
        ("openai", "gpt-5.2-codex"),
        ("anthropic", "claude-sonnet-4-6"),
        ("gemini", "gemini-2.5-pro"),
    ):
        with pytest.raises(ModelConfigError, match="unsupported"):
            store.create(
                provider_id=legacy_provider,
                model_id=legacy_model,
                api_key="legacy-secret-value",
            )
    with pytest.raises(ModelConfigError, match="API key"):
        store.update(
            "MiniMax-M3",
            provider_id="minimax",
            model_id="MiniMax-M3",
            api_key="bad key",
        )

    assert store.path.read_bytes() == before


def test_api_key_is_an_opaque_nonempty_local_value(tmp_path: Path) -> None:
    store = _store(tmp_path)

    created = store.create(
        provider_id="deepseek",
        model_id="deepseek-flash",
        api_key="sk-xxx",
    )

    assert created.api_key == "sk-xxx"


def test_invalid_existing_file_fails_closed(tmp_path: Path) -> None:
    data = tmp_path / "data"
    data.mkdir(mode=0o700)
    path = data / "models.json"
    path.write_text('{"not":"an array"}', encoding="utf-8")
    path.chmod(0o600)

    store = ModelConfigStore(data)
    with pytest.raises(ModelConfigError, match="invalid"):
        store.initialize()


def test_public_model_config_includes_api_key_for_local_display(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.create(
        provider_id="deepseek",
        model_id="deepseek-flash",
        api_key="sk-local-secret",
    )
    public_models = store.public_list()
    assert len(public_models) == 1
    assert public_models[0].api_key == "sk-local-secret"
    wire_dict = public_models[0].to_wire_dict(exclude_none=True)
    assert wire_dict["apiKey"] == "sk-local-secret"


def test_reorder_persists_new_order_and_fails_closed_on_invalid_input(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.create(provider_id="deepseek", model_id="deepseek-flash", api_key="sk-1")
    store.create(provider_id="kimi", model_id="kimi-k3", api_key="sk-2")
    store.create(provider_id="zhipu", model_id="glm-5.4", api_key="sk-3")

    reordered = store.reorder(["glm-5.4", "deepseek-flash", "kimi-k3"])
    assert [model.id for model in reordered] == ["glm-5.4", "deepseek-flash", "kimi-k3"]

    reloaded = ModelConfigStore(store.data_directory)
    reloaded.initialize()
    assert [model.id for model in reloaded.list()] == ["glm-5.4", "deepseek-flash", "kimi-k3"]
    assert store.path is not None
    assert stat.S_IMODE(store.path.stat().st_mode) == 0o600

    before = store.path.read_bytes()
    # Duplicate IDs fail closed
    with pytest.raises(ModelConfigError, match="duplicate"):
        store.reorder(["glm-5.4", "glm-5.4", "kimi-k3"])
    # Missing saved model fails closed
    with pytest.raises(ModelConfigError, match="exactly once"):
        store.reorder(["glm-5.4", "deepseek-flash"])
    # Unknown model ID fails closed
    with pytest.raises(ModelConfigError, match="exactly once"):
        store.reorder(["glm-5.4", "deepseek-flash", "kimi-k3", "MiniMax-M3"])
    assert store.path.read_bytes() == before

    # Read-only store fails closed
    store.read_only = True
    with pytest.raises(ModelConfigError, match="read-only"):
        store.reorder(["kimi-k3", "glm-5.4", "deepseek-flash"])


def test_reorder_accepts_memory_only_models_and_writes_only_persisted_order(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.create(provider_id="deepseek", model_id="deepseek-flash", api_key="sk-1")
    store.create(provider_id="kimi", model_id="kimi-k3", api_key="sk-2")
    store.create(provider_id="zhipu", model_id="glm-5.4", api_key="sk-memory", persist=False)
    assert [model.id for model in store.list()] == ["deepseek-flash", "kimi-k3", "glm-5.4"]

    reordered = store.reorder(["glm-5.4", "kimi-k3", "deepseek-flash"])

    # Memory-only models stay after persisted ones; the persisted order is saved.
    assert [model.id for model in reordered] == ["kimi-k3", "deepseek-flash", "glm-5.4"]
    assert store.path is not None
    assert "sk-memory" not in store.path.read_text(encoding="utf-8")
    reloaded = ModelConfigStore(store.data_directory)
    reloaded.initialize()
    assert [model.id for model in reloaded.list()] == ["kimi-k3", "deepseek-flash"]

    # The memory-only model still has to be listed exactly once.
    with pytest.raises(ModelConfigError, match="exactly once"):
        store.reorder(["kimi-k3", "deepseek-flash"])


def test_existing_deepseek_flash_and_custom_image_settings_are_not_overwritten(
    tmp_path: Path,
) -> None:
    from eidos_runtime.model.config import CustomModelSettings

    store = _store(tmp_path)
    assert store.path is not None
    store.path.write_text(
        json.dumps([
            {
                "id": "deepseek-flash",
                "name": "My DeepSeek Flash",
                "vendor": "DeepSeek",
                "url": "https://api.deepseek.com/chat/completions",
                "apiKey": "sk-deepseek-existing",
                "supportsToolCall": True,
                "supportsImages": False,
                "supportsReasoning": True,
                "reasoning": {
                    "defaultSelection": "high",
                    "selections": ["none", "low", "high", "max"],
                },
            }
        ]),
        encoding="utf-8",
    )
    store.path.chmod(0o600)
    store.initialize()

    saved = store.get("deepseek-flash")
    assert saved is not None
    assert saved.name == "My DeepSeek Flash"
    assert saved.supports_images is False
    assert MODEL_CATALOG.profile("deepseek-flash").supports_images is True
    assert MODEL_CATALOG.profile("deepseek-flash", config=saved).supports_images is False
    assert MODEL_CATALOG.input_modalities_for("deepseek-flash", config=saved) == ("text",)
    public_saved = next(model for model in store.public_list() if model.id == "deepseek-flash")
    assert public_saved.supports_images is False
    assert public_saved.input_modalities == ("text",)
    assert json.loads(store.path.read_text(encoding="utf-8"))[0]["supportsImages"] is False

    custom_text_only = store.create(
        provider_id="custom",
        model_id="deepseek-flash",
        api_key="sk-custom-text",
        custom=CustomModelSettings(
            providerName="Custom DeepSeek",
            baseUrl="https://example.invalid/v1",
            name="Custom Flash Text",
            supportsToolCall=True,
            supportsImages=False,
            reasoningFormat="deepseek",
        ),
    )
    custom_vision = store.create(
        provider_id="custom",
        model_id="deepseek-flash",
        api_key="sk-custom-vision",
        custom=CustomModelSettings(
            providerName="Custom DeepSeek",
            baseUrl="https://example.invalid/v1",
            name="Custom Flash Vision",
            supportsToolCall=True,
            supportsImages=True,
            reasoningFormat="deepseek",
        ),
    )
    assert MODEL_CATALOG.profile(custom_text_only.id, config=custom_text_only).supports_images is False
    assert MODEL_CATALOG.input_modalities_for(custom_text_only.id, config=custom_text_only) == ("text",)
    assert MODEL_CATALOG.profile(custom_vision.id, config=custom_vision).supports_images is True
    assert MODEL_CATALOG.input_modalities_for(custom_vision.id, config=custom_vision) == ("text", "image")

    for text_only_id in ("glm-5.3", "deepseek-v4-flash-ga-260731"):
        provider_id = MODEL_CATALOG.provider_id_for(text_only_id)
        text_config = MODEL_CATALOG.materialize(provider_id, text_only_id, "sk-text")
        assert text_config.supports_images is False
        assert MODEL_CATALOG.profile(text_only_id).supports_images is False
        assert MODEL_CATALOG.profile(text_only_id, config=text_config).supports_images is False
        assert MODEL_CATALOG.input_modalities_for(text_only_id, config=text_config) == ("text",)
