"""One tool-free rubric vote using the locked OpenAI SDK."""

import json
import os
import sys
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from openai import OpenAI, OpenAIError


def loopback_endpoint(url):
    host = urlsplit(url).hostname
    if host == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def request_vote(request, key, *, timeout=50):
    base_url = request["baseUrl"]
    transport = {}
    if loopback_endpoint(base_url):
        # OS and environment proxies must not intercept the local model.
        transport["http_client"] = httpx.Client(trust_env=False, timeout=timeout)
    try:
        with OpenAI(
            api_key=key or "local-model",
            base_url=base_url,
            timeout=timeout,
            max_retries=0,
            **transport,
        ) as client:
            result = client.chat.completions.create(
                model=request["modelId"],
                messages=request["messages"],
                max_tokens=request["maxOutputTokens"],
                response_format={"type": "json_object"},
            )
    except OpenAIError as error:
        return {"error": type(error).__name__}
    choice = result.choices[0] if result.choices else None
    return {
        "vote": choice.message.content
        if choice and choice.finish_reason == "stop"
        else None,
        "finishReason": choice.finish_reason if choice else None,
        "model": result.model,
        "usage": result.usage.model_dump() if result.usage else None,
    }


def main() -> None:
    request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    key = os.environ.get("ARK_API_KEY")
    if not key:
        raise SystemExit("missing_judge_credential")
    print(json.dumps(request_vote(request, key)))


if __name__ == "__main__":
    main()
