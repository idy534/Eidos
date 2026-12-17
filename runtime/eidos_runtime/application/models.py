"""Local multi-model configuration use cases."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import TypeVar

from eidos_runtime.application.errors import (
    ApplicationError,
    ApplicationInvalidParamsError,
)
from eidos_runtime.model.config import (
    CustomModelSettings,
    QoderModelSettings,
    ModelConfig,
    ModelConfigError,
    ModelConfigStore,
    ModelProfileReadOnlyError,
    model_presets,
    public_model_config,
    normalize_model_base_url,
)
from eidos_runtime.model.discovery import CustomProviderRequest


_T = TypeVar("_T")


class ModelApplication:
    """Owns the public model methods over ``~/.eidos/models.json``."""

    def __init__(self, store: ModelConfigStore, *, qoder_name: Callable[[str], str | None] | None = None) -> None:
        self._store = store
        self._qoder_name = qoder_name or (lambda _model_id: None)

    def presets(self) -> dict[str, object]:
        return model_presets()

    def discovery_credentials(self, request: CustomProviderRequest) -> tuple[str, str]:
        if request.api_key is not None:
            return request.base_url, request.api_key
        if request.config_id is None:
            return request.base_url, ""
        config = self._store.get(request.config_id)
        if config is None or config.custom is None:
            raise ApplicationInvalidParamsError("INVALID_PARAMS", "只能测试自定义提供商。")
        if normalize_model_base_url(config.url) != request.base_url:
            raise ApplicationInvalidParamsError("INVALID_PARAMS", "修改接口地址后，请重新填写 API Key 或选择无需 API Key。")
        return request.base_url, config.api_key

    def list_models(self) -> dict[str, object]:
        models = self._store.public_list()
        return {
            "models": [model.to_wire_dict(exclude_none=True) for model in models],
            "defaultModelId": models[0].id if models else None,
        }

    def create(
        self, *, provider: str, model_id: str, api_key: str,
        custom: CustomModelSettings | None = None,
        qoder: QoderModelSettings | None = None,
        persist: bool = True,
    ) -> dict[str, object]:
        return self._public(
            self._call(
                lambda: self._store.create(
                    provider_id=provider,
                    model_id=model_id,
                    api_key=api_key,
                    custom=custom,
                    qoder=qoder,
                    qoder_name=self._qoder_name(model_id) if provider == "qoder" else None,
                    persist=persist,
                )
            )
        )

    def update(
        self,
        existing_id: str,
        *,
        provider: str,
        model_id: str,
        api_key: str | None,
        custom: CustomModelSettings | None = None,
        qoder: QoderModelSettings | None = None,
    ) -> dict[str, object]:
        return self._public(
            self._call(
                lambda: self._store.update(
                    existing_id,
                    provider_id=provider,
                    model_id=model_id,
                    api_key=api_key,
                    custom=custom,
                    qoder=qoder,
                    qoder_name=self._qoder_name(model_id) if provider == "qoder" else None,
                )
            )
        )

    def delete(self, model_id: str) -> dict[str, object]:
        deleted = self._call(lambda: self._store.delete(model_id))
        return {"deletedModelId": deleted.id}

    def reorder(self, model_ids: Sequence[str]) -> dict[str, object]:
        self._call(lambda: self._store.reorder(model_ids))
        return self.list_models()

    @staticmethod
    def _public(config: ModelConfig) -> dict[str, object]:
        return public_model_config(config).to_wire_dict(exclude_none=True)

    @staticmethod
    def _call(operation: Callable[[], _T]) -> _T:
        try:
            return operation()
        except ModelProfileReadOnlyError as error:
            raise ApplicationError("PROFILE_READ_ONLY", str(error)) from error
        except ModelConfigError as error:
            if "not found" in str(error):
                raise ApplicationError("RESOURCE_NOT_FOUND", str(error)) from error
            raise ApplicationInvalidParamsError("INVALID_PARAMS", str(error)) from error


__all__ = ["ModelApplication"]
