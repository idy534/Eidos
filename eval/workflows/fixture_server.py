"""Serve case-local tool fixtures over a loopback MCP connection."""

import asyncio
import json
import socket
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone

import uvicorn
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

from runtime.eidos_runtime.tools.json_schema import (
    BoundedJsonSchema,
    JsonSchemaValidationError,
)

from .suite import save_json

TOOL_PREFIX = "mcp__fixture__"
MAX_CALLS = 200
MAX_RESULT_BYTES = 256 * 1024


def validate_fixtures(case):
    for tool in case.tools:
        try:
            validator = BoundedJsonSchema(tool.schema_)
            for reply in tool.replies:
                validator.validate(reply.arguments)
                if (
                    len(json.dumps(reply.result, ensure_ascii=False).encode())
                    > MAX_RESULT_BYTES
                ):
                    raise ValueError(f"模拟回复过大 {tool.name}")
        except JsonSchemaValidationError as error:
            raise ValueError(f"模拟工具定义无效 {tool.name} {error.code}") from None


class FixtureHTTPServer(uvicorn.Server):
    @contextmanager
    def capture_signals(self):
        # The command owns signal handling and Runtime shutdown.
        yield


@asynccontextmanager
async def serve_fixtures(case, directory):
    journal = []
    if not case.tools:
        yield None
        return

    responses = {tool.name: list(tool.replies) for tool in case.tools}
    validators = {tool.name: BoundedJsonSchema(tool.schema_) for tool in case.tools}
    tools = [
        types.Tool(
            name=t.name,
            description=t.description,
            input_schema=t.schema_,
            annotations=types.ToolAnnotations(read_only_hint=t.readOnly),
        )
        for t in case.tools
    ]

    async def list_tools(_context, _params):
        return types.ListToolsResult(tools=tools)

    async def call_tool(_context, request):
        if len(journal) >= MAX_CALLS:
            raise ValueError("模拟调用超过上限")
        args = request.arguments or {}
        queue = responses.get(request.name)
        match = next(
            (i for i, reply in enumerate(queue or ()) if reply.arguments == args), None
        )
        try:
            if queue is None or match is None:
                raise JsonSchemaValidationError("fixture_input_not_matched")
            validators[request.name].validate(args)
        except JsonSchemaValidationError:
            result, error = {"error": "fixture_input_not_matched"}, True
        else:
            reply = queue.pop(match)
            result, error = reply.result, reply.error
        # The persisted Runtime call contains the redacted request and result.
        journal.append(
            {
                "name": request.name,
                "error": error,
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
        )
        return types.CallToolResult(
            is_error=error,
            content=[
                types.TextContent(
                    type="text", text=json.dumps(result, ensure_ascii=False)
                ),
            ],
        )

    server = Server(
        "workflow-fixture", on_list_tools=list_tools, on_call_tool=call_tool
    )
    manager = StreamableHTTPSessionManager(
        server, stateless=True, json_response=True, max_sessions=8
    )
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/mcp"
        plugin = directory / "plugin"
        plugin.mkdir(mode=0o700)
        save_json(
            plugin / "plugin.json", {"name": "workflow-fixture", "version": "1.0.0"}
        )
        save_json(
            plugin / "mcp.json",
            {"mcpServers": {"fixture": {"type": "streamable-http", "url": url}}},
        )
        http = FixtureHTTPServer(
            uvicorn.Config(
                manager.handle_request,
                interface="asgi3",
                lifespan="off",
                log_level="warning",
                timeout_graceful_shutdown=5,
            )
        )
        failure = None
        async with manager.run():
            serving = asyncio.create_task(http.serve(sockets=[listener]))
            try:
                async with asyncio.timeout(10):
                    while not http.started:
                        if serving.done():
                            await serving
                            raise RuntimeError("模拟 MCP 服务未启动")
                        await asyncio.sleep(0.02)
                yield plugin
            except Exception as error:
                # Leave the MCP task group cleanly so callers see a case failure
                # such as TimeoutError instead of an ExceptionGroup.
                failure = error
            finally:
                http.should_exit = True
                await serving
                save_json(directory / "fixture-calls.json", journal)
        if failure is not None:
            raise failure
