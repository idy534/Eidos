"""One tool-free rubric vote using the locked OpenAI SDK."""

import json
import os
import sys
from pathlib import Path

from openai import OpenAI, OpenAIError


def main() -> None:
    request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    key = os.environ.get("ARK_API_KEY")
    if not key:
        raise SystemExit("missing_judge_credential")
    try:
        with OpenAI(api_key=key, base_url=request["baseUrl"], timeout=50, max_retries=0) as client:
            result = client.chat.completions.create(
                model=request["modelId"],
                messages=request["messages"],
                max_tokens=request["maxOutputTokens"],
                response_format={"type": "json_object"},
            )
    except OpenAIError as error:
        # Provider errors can echo request bodies or headers.
        print(json.dumps({"error": type(error).__name__}))
        return
    choice = result.choices[0] if result.choices else None
    print(json.dumps({
        "vote": choice.message.content if choice and choice.finish_reason == "stop" else None,
        "model": result.model,
        "usage": result.usage.model_dump() if result.usage else None,
    }))


if __name__ == "__main__":
    main()
