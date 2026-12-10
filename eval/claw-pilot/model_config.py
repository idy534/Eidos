"""Read a model profile without writing credentials to the batch.

A selector is either the name or ID of a Desktop model in ``~/.eidos/models.json``
or the path of a private profile file (0600, outside the repository) such as::

    {"name": "...", "providerName": "...", "modelId": "...", "url": "https://.../v3",
     "apiKey": "...", "reasoning": "high", "reasoningSelections": ["none", "low", "high"],
     "contextWindowTokens": 1048576, "maxOutputTokens": 131072, "supportsImages": false}
"""

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit


@dataclass(frozen=True)
class ModelProfile:
    name: str
    model_id: str
    base_url: str
    max_output_tokens: int
    api_key: str = field(repr=False)
    reasoning: str | None = None
    # The Runtime's model/create custom settings for this endpoint (no key).
    custom: dict = field(default_factory=dict, repr=False)


def _checked_url(url):
    endpoint = urlsplit(url)
    if endpoint.scheme not in ("http", "https") or not endpoint.hostname or (
        endpoint.username or endpoint.password or endpoint.query or endpoint.fragment
    ):
        raise ValueError("评测模型需要使用普通 HTTP 或 HTTPS 地址")
    return url.rstrip("/").removesuffix("/chat/completions")


def _from_file(path):
    if path.stat().st_mode & 0o077:
        raise ValueError(f"{path} 含 API Key，权限需要是 0600")
    value = json.loads(path.read_text(encoding="utf-8"))
    base_url = _checked_url(value["url"])
    selections = value.get("reasoningSelections") or []
    reasoning = value.get("reasoning")
    if reasoning and reasoning not in selections:
        raise ValueError("reasoning 需要在 reasoningSelections 中")
    max_output = int(value.get("maxOutputTokens") or 8192)
    custom = {
        "providerName": value.get("providerName") or "Evaluation",
        "name": value["name"], "baseUrl": base_url, "wireApi": "chat_completions",
        "contextWindowTokens": int(value.get("contextWindowTokens") or 131072), "maxOutputTokens": max_output,
        "supportsToolCall": bool(value.get("supportsToolCall", True)),
        "supportsImages": bool(value.get("supportsImages", False)),
        **({"reasoningControl": "configured", "reasoningFormat": value.get("reasoningFormat", "openai"),
            "reasoning": {"defaultSelection": reasoning or selections[0], "selections": selections}}
           if selections else {"reasoningControl": "provider_default"}),
    }
    return ModelProfile(value["name"], value["modelId"], base_url, max_output, value.get("apiKey") or "",
                        reasoning, custom)


def _from_desktop(selector):
    path = Path.home() / ".eidos" / "models.json"
    profiles = json.loads(path.read_text(encoding="utf-8"))
    matches = [p for p in profiles if selector in (p.get("name"), p.get("id"))]
    if len(matches) != 1:
        raise ValueError(f"Eidos 模型配置需要唯一匹配 {selector}")
    profile, = matches
    custom = profile.get("custom") or {}
    if custom.get("wireApi") != "chat_completions":
        raise ValueError(f"{selector} 需要使用 Chat Completions 配置")
    base_url = _checked_url(profile["url"])
    reasoning = profile.get("reasoning") or None
    settings = {
        **{key: custom[key] for key in ("providerId", "providerName", "contextWindowTokens", "maxOutputTokens",
                                        "reasoningFormat", "reasoningControl", "outputTokenField") if key in custom},
        "providerName": custom.get("providerName") or profile.get("vendor") or "Evaluation",
        "name": profile["name"], "baseUrl": base_url, "wireApi": "chat_completions",
        "supportsToolCall": bool(profile.get("supportsToolCall")), "supportsImages": bool(profile.get("supportsImages")),
        **({"reasoning": reasoning} if reasoning else {}),
    }
    return ModelProfile(profile["name"], profile["modelId"], base_url, custom.get("maxOutputTokens") or 8192,
                        profile.get("apiKey") or "", (reasoning or {}).get("defaultSelection"), settings)


def load_chat_profile(selector, *, require_tools=False):
    path = Path(os.path.expanduser(selector))
    profile = _from_file(path) if path.is_absolute() and path.is_file() else _from_desktop(selector)
    if require_tools and not profile.custom.get("supportsToolCall"):
        raise ValueError(f"{selector} 需要支持工具调用")
    return profile


def exec_model_config(profile):
    """The ``eidos exec --model-config`` body. The key travels separately, in memory."""
    return {"provider": "custom", "modelId": profile.model_id, "custom": profile.custom}
