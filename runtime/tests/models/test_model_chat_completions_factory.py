from __future__ import annotations

import httpx2 as httpx
import pytest
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.deepseek import DeepSeekProvider
from pydantic_ai.providers.moonshotai import MoonshotAIProvider
from pydantic_ai.providers.openai import OpenAIProvider

from eidos_runtime.model.config import MODEL_CATALOG
from eidos_runtime.model.pydantic_factory import build_model, build_provider


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("provider_id", "model_id", "expected_wire_model", "provider_type", "base_url"),
    [
        (
            "deepseek",
            "deepseek-flash",
            "deepseek-flash",
            DeepSeekProvider,
            "https://api.deepseek.com",
        ),
        (
            "minimax",
            "MiniMax-M4",
            "MiniMax-M4",
            OpenAIProvider,
            "https://api.minimaxi.com/v1",
        ),
        (
            "minimax",
            "MiniMax-M3",
            "MiniMax-M3",
            OpenAIProvider,
            "https://api.minimaxi.com/v1",
        ),
        (
            "kimi",
            "kimi-k3",
            "kimi-k3",
            MoonshotAIProvider,
            "https://api.moonshot.cn/v1",
        ),
        (
            "zhipu",
            "glm-5.4",
            "glm-5.4",
            OpenAIProvider,
            "https://open.bigmodel.cn/api/paas/v4",
        ),
        (
            "volcengine",
            "deepseek-v4-flash-ga-260731",
            "deepseek-v4-flash-ga-260731",
            OpenAIProvider,
            "https://ark.cn-beijing.volces.com/api/plan/v3",
        ),
        (
            "volcengine",
            "volcengine-glm-5.4",
            "glm-5.4",
            OpenAIProvider,
            "https://ark.cn-beijing.volces.com/api/plan/v3",
        ),
        (
            "volcengine",
            "kimi-k3.1-pro",
            "kimi-k3.1-pro",
            OpenAIProvider,
            "https://ark.cn-beijing.volces.com/api/plan/v3",
        ),
        (
            "volcengine",
            "minimax-m4",
            "minimax-m4",
            OpenAIProvider,
            "https://ark.cn-beijing.volces.com/api/plan/v3",
        ),
    ],
)
async def test_all_catalog_providers_use_openai_chat_completions(
    provider_id: str,
    model_id: str,
    expected_wire_model: str,
    provider_type: type[object],
    base_url: str,
) -> None:
    config = MODEL_CATALOG.materialize(provider_id, model_id, "sk-xxx")
    provider, client, retry_client = build_provider(
        config,
        timeout=httpx.Timeout(30),
    )
    try:
        assert isinstance(provider, provider_type)
        assert str(client.base_url).rstrip("/") == base_url
        model = build_model(config, provider)
        assert isinstance(model, OpenAIChatModel)
        assert model.model_name == expected_wire_model
    finally:
        await client.close()
        await retry_client.aclose()
