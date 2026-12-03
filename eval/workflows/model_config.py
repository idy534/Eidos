"""Read an existing Desktop model profile without writing credentials to the batch."""

import json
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
    identity: dict = field(default_factory=dict)


def identity_of(profile):
    # Record only fields used by the Runtime or judge. The API key may rotate.
    keys = (
        "id",
        "name",
        "modelId",
        "url",
        "vendor",
        "supportsToolCall",
        "supportsImages",
    )
    custom_keys = (
        "providerId",
        "wireApi",
        "contextWindowTokens",
        "maxOutputTokens",
        "reasoningFormat",
        "reasoningControl",
        "outputTokenField",
    )
    identity = {key: profile.get(key) for key in keys}
    custom = profile.get("custom") or {}
    identity["custom"] = {key: custom.get(key) for key in custom_keys}
    reasoning = profile.get("reasoning")
    identity["reasoning"] = (
        {key: reasoning.get(key) for key in ("defaultSelection", "selections")}
        if reasoning
        else None
    )
    return identity


def load_chat_profile(selector, *, require_tools=False):
    path = Path.home() / ".eidos" / "models.json"
    profiles = json.loads(path.read_text(encoding="utf-8"))
    matches = [p for p in profiles if selector in (p.get("name"), p.get("id"))]
    if len(matches) != 1:
        raise ValueError(f"Eidos 模型配置需要唯一匹配 {selector}")
    (profile,) = matches
    custom = profile.get("custom") or {}
    if custom.get("wireApi") != "chat_completions" or (
        require_tools and not profile.get("supportsToolCall")
    ):
        raise ValueError(f"{selector} 需要使用支持本次评测的 Chat Completions 配置")
    key = profile.get("apiKey") or ""
    endpoint = urlsplit(profile["url"])
    if (
        endpoint.scheme not in ("http", "https")
        or not endpoint.hostname
        or (key and key in profile["url"])
        or (
            endpoint.username
            or endpoint.password
            or endpoint.query
            or endpoint.fragment
        )
    ):
        raise ValueError("评测模型需要使用普通 HTTP 或 HTTPS 地址")
    return ModelProfile(
        profile["name"],
        profile["modelId"],
        profile["url"].rstrip("/").removesuffix("/chat/completions"),
        custom.get("maxOutputTokens") or 8192,
        key,
        identity_of(profile),
    )


def matched_profile(selector, expected, *, require_tools=False):
    if selector is None:
        return None
    profile = load_chat_profile(selector, require_tools=require_tools)
    if not expected or profile.identity != expected:
        raise ValueError(f"模型配置与批次记录不一致 {selector}，请使用新批次")
    return profile
