"""A CLI session borrows Desktop models read-only and keeps its own keys in memory."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from eidos_runtime.model.config import (
    MODEL_CATALOG,
    ModelConfigStore,
    ModelProfileReadOnlyError,
)
from eidos_runtime.resource_paths import read_only_profile_directory
from eidos_runtime.sandbox.permissions import base_permission_profile_for_workspace

SECRET = "sk-cli-memory-only-7f3a9c"


def _profile_with_model(tmp_path: Path) -> Path:
    profile = tmp_path / "profile"
    profile.mkdir(mode=0o700)
    seeded = ModelConfigStore(profile)
    seeded.initialize()
    seeded.create(provider_id="deepseek", model_id="deepseek-flash", api_key="sk-desktop-key")
    return profile


def _session_store(tmp_path: Path, profile: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[ModelConfigStore, Path]:
    state = tmp_path / "session" / "state"
    state.mkdir(parents=True, mode=0o700)
    monkeypatch.setenv("EIDOS_DATA_DIR", str(state))
    monkeypatch.setenv("EIDOS_PROFILE_DIR", str(profile))
    store = ModelConfigStore(state)
    store.initialize()
    return store, state


def test_cli_session_reads_profile_models_without_changing_them(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile_with_model(tmp_path)
    before = (profile / "models.json").read_bytes()
    store, state = _session_store(tmp_path, profile, monkeypatch)

    assert store.read_only
    assert [model.id for model in store.list()] == ["deepseek-flash"]
    with pytest.raises(ModelProfileReadOnlyError):
        store.create(provider_id="kimi", model_id="kimi-k3", api_key="sk-other")
    with pytest.raises(ModelProfileReadOnlyError):
        store.update("deepseek-flash", provider_id="deepseek", model_id="deepseek-flash", api_key="sk-new")
    with pytest.raises(ModelProfileReadOnlyError):
        store.delete("deepseek-flash")
    store.refresh_qoder_names({"anything": "Renamed"})

    assert (profile / "models.json").read_bytes() == before
    assert not (state / "models.json").exists()


def test_memory_only_model_is_never_written(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile_with_model(tmp_path)
    store, state = _session_store(tmp_path, profile, monkeypatch)

    created = store.create(provider_id="kimi", model_id="kimi-k3", api_key=SECRET, persist=False)

    assert created.id == MODEL_CATALOG.canonical_id("kimi-k3")
    assert store.get(created.id) is not None and store.get(created.id).api_key == SECRET
    assert {model.id for model in store.list()} == {"deepseek-flash", created.id}
    for directory in (profile, state):
        for path in directory.rglob("*"):
            if path.is_file():
                assert SECRET.encode() not in path.read_bytes(), path

    # A fresh process sees only what is on disk.
    reopened = ModelConfigStore(state)
    reopened.initialize()
    assert [model.id for model in reopened.list()] == ["deepseek-flash"]


def test_memory_only_model_shadows_the_profile_copy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile_with_model(tmp_path)
    store, _state = _session_store(tmp_path, profile, monkeypatch)

    store.create(provider_id="deepseek", model_id="deepseek-flash", api_key=SECRET, persist=False)

    assert [model.api_key for model in store.list() if model.id == "deepseek-flash"] == [SECRET]


def test_writable_store_keeps_memory_only_models_out_of_models_json(tmp_path: Path) -> None:
    data = tmp_path / "data"
    data.mkdir(mode=0o700)
    store = ModelConfigStore(data)
    store.initialize()

    store.create(provider_id="deepseek", model_id="deepseek-flash", api_key=SECRET, persist=False)

    assert not store.read_only
    assert not (data / "models.json").exists() or SECRET not in (data / "models.json").read_text()
    with pytest.raises(Exception, match="内存"):
        store.create(provider_id="qoder", model_id="any", api_key="", persist=False)


def test_profile_equal_to_data_directory_is_not_read_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("EIDOS_PROFILE_DIR", str(data))

    assert read_only_profile_directory(data) is None
    store = ModelConfigStore(data)
    store.initialize()
    assert not store.read_only


def test_agent_cannot_read_the_borrowed_profile(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    profile = _profile_with_model(tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    state = tmp_path / "session" / "state"
    state.mkdir(parents=True)
    monkeypatch.setenv("EIDOS_PROFILE_DIR", str(profile))

    permissions = base_permission_profile_for_workspace(workspace, state)

    denied = {entry.path for entry in permissions.permanent_denies}
    assert str(profile.resolve()) in denied
    assert str(state.resolve()) in denied
    assert json.loads((profile / "models.json").read_text())  # Still readable by the Runtime itself.
