from __future__ import annotations

import json
import threading
from typing import TYPE_CHECKING, cast

from eidos_runtime.domain.web_search import PROVIDER_NAMES
from eidos_runtime.infrastructure.web_search import PROVIDER_HOSTS
from eidos_runtime.runtime.web_access import web_access
from eidos_runtime.runtime.tool_execution import PreparedToolExecution, HandlerOutcome
from eidos_runtime.tools.web_search import (
    WebSearchAdapter,
    WebSearchToolRuntime,
    search_error,
)
from eidos_runtime.i18n import t

if TYPE_CHECKING:
    from eidos_runtime.model.client import ModelToolCall
    from eidos_runtime.runtime.tool_runtime import ToolCallRuntime


def invoke_web_search(
    context: ToolCallRuntime,
    runtime: WebSearchToolRuntime,
    run_id: str,
    item: dict[str, object],
    call: ModelToolCall,
    cancel: threading.Event,
) -> HandlerOutcome:
    adapter = cast(WebSearchAdapter, runtime.implementation)
    snapshot = adapter.snapshot
    host = PROVIDER_HOSTS[snapshot.provider]
    count = (
        call.arguments.get("count")
        or snapshot.config.options(snapshot.provider).default_count
    )
    provider_name = t(PROVIDER_NAMES[snapshot.provider])
    prepared = runtime.prepare(context, call.arguments, cancel)
    execution = PreparedToolExecution(
        approval_description={
            "kind": "network_access",
            "summary": t("本次搜索使用 {provider_name}，最多请求 {count} 条结果。Eidos 会将查询发送给该服务，服务可能计费。", provider_name=provider_name, count=count),
            "toolName": "web_search",
            "hosts": [host],
            "target": call.arguments.get("query"),
        },
        intent_preconditions={
            "provider": snapshot.provider,
            "host": host,
            "query": call.arguments.get("query"),
            "count": count,
        },
        transition_reason="web_search_network_approval",
    )
    pending = context.store.typed_runtime_repository().read_pending_approval(run_id)
    access = web_access(context.store, run_id)
    ask_user = access is not None and not access.automatic
    pending_grant = pending is not None and json.loads(pending.request_json).get("grantScope") == "run"
    ask_user = ask_user or pending_grant
    granted = ask_user and pending is None and context.store.run_network_host_granted(run_id, "web_search", host)
    if pending is not None or (ask_user and not granted):
        if ask_user:
            execution = execution.model_copy(update={
                "approval_description": {
                    **execution.approval_description,
                    **({"grantScope": "run"} if pending is None or pending_grant else {}),
                },
                "transition_reason": "web_access_confirmation",
            })
        # Keep an already pending decision recoverable across a policy upgrade.
        approval = context.controller.authorize_side_effect(
            run_id=run_id, item=item, prepared=execution, cancel=cancel
        )
        if approval.decision != "approve":
            return HandlerOutcome(
                search_error(
                    "user_rejected_network", approval.feedback or t("用户拒绝了本次网页搜索。")
                ),
                "declined",
            )
    else:
        context.controller.authorize_workspace_side_effect(
            item=item,
            prepared=execution.model_copy(update={"intent_preconditions": {
                **execution.intent_preconditions,
                "authorization": "run_host_grant" if granted else "configured_web_search",
                **({"webAccessRevision": access.revision} if access and access.automatic else {}),
            }}),
        )
    if context.async_kernel is None:
        return HandlerOutcome(
            search_error("web_search_unavailable", t("搜索执行环境尚未就绪。")),
            "completed",
        )

    raw = context.controller.run_async_side_effect(
        cancel, lambda: context.async_kernel.start_task(adapter.search, call.arguments, owner_id=run_id),
    )
    return HandlerOutcome(runtime.verify(context, prepared, raw, cancel).result, "completed")
