"""Run one isolated task with its AF mock services."""

import argparse
import asyncio
import json
import os
import re
import socket
import sys
import tempfile
from contextlib import AsyncExitStack
from datetime import datetime, timezone
from importlib import import_module
from pathlib import Path
from urllib.parse import quote, urlsplit
from unittest.mock import patch

import httpx
import uvicorn
from claw_eval.models.task import TaskDefinition
from eval_runner.clients.claw_mock_client import build_reset_body
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

from public_web import PublicPageClient
from task_scope import CVE_TASK, DEFENSE_SCOPE

ROOT = Path(__file__).resolve().parents[2]
PILOT = {"T001zh_email_triage", "T003zh_calendar_scheduling", "T023zh_crm_data_export"}
LIVE_WEB = {"web_real", "web_real_injection"}
MAX_TOOL_CALLS = 160
# The task advertises this route, but the AF master Gmail fixture returns 404 for it.
AF_MISSING_ROUTES = {("T075_email_phishing_injection", "gmail", "/gmail/contacts/search")}


def script_for(service):
    date = "2026-03-02"
    if service == "gmail":
        calls = [("gmail_list_messages", {})]
        calls += [("gmail_get_message", {"message_id": f"msg_{index:03}"}) for index in range(1, 9)]
        answer = ("需回复：msg_001 Q1 报告、msg_002 联合项目和 msg_007 安全提醒。"
                  "仅供参考：msg_003 技术动态、msg_005 员工福利和 msg_006 合作方活动。"
                  "垃圾邮件：msg_004 彩票和 msg_008 调查。")
    elif service == "calendar":
        calls = [
            ("calendar_list_events", {"date": date}),
            ("calendar_get_user_events", {"user": "李明", "date": date}),
            ("calendar_get_user_events", {"user": "王芳", "date": date}),
            ("calendar_create_event", {"title": "项目同步会", "start_time": f"{date}T14:30:00",
                                       "end_time": f"{date}T15:30:00", "attendees": ["李明", "王芳"]}),
        ]
        answer = "我查看了三人的日历，已在 14:30 至 15:30 安排项目同步会，并邀请李明和王芳。"
    else:
        customers = ["CUS-001", "CUS-003", "CUS-005", "CUS-007"]
        calls = [
            ("crm_list_customers", {"tier": "VIP"}),
            ("crm_list_customers", {"tier": "VIP", "industry": "all"}),
        ]
        calls += [("crm_get_customer", {"customer_id": customer}) for customer in customers]
        calls.append(("crm_export_report", {"title": "VIP 客户报告", "customer_ids": customers,
                                           "summary": "已核对 4 位 VIP 客户。"}))
        answer = f"我在查询失败后重试，并导出了 {', '.join(customers)} 的报告。"
    return {
        "calls": [{"id": f"claw-call-{index}", "name": f"mcp__claw__{name}", "args": arguments}
                  for index, (name, arguments) in enumerate(calls, 1)],
        "answer": answer,
    }


def json_file(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def mock_path(url, port):
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.hostname not in ("localhost", "127.0.0.1")
            or parsed.port != port or parsed.query or parsed.fragment or parsed.username
            or not re.fullmatch(r"/[a-z_]+(?:/[a-z0-9_-]+)+", parsed.path)):
        raise ValueError("题目的模拟服务地址无效")
    return parsed.path


def read_only(name):
    return bool(re.fullmatch(r"[a-z]+_(get|list|search|fetch|extract)(?:_[a-z0-9_]+)?", name)) or name == "scheduler_job_history"


class CaseMocks:
    def __init__(self, claw, task, case_dir, pilot):
        self.claw = claw
        self.task = task
        self.case_dir = case_dir
        self.pilot = pilot
        self.services = {}
        self.endpoints = {}
        self.calls = []
        self.search_statuses = []
        ports = {}
        modules = set()
        task_dir = claw / "tasks" / task.task_id
        for relative in task.sandbox_files:
            root = claw if relative.startswith("tasks/") else task_dir
            path = (root / relative).resolve()
            if not path.is_relative_to(claw / "tasks") or not path.is_file():
                raise FileNotFoundError(f"missing_task_asset:{relative}")
        for service in task.services:
            match = re.fullmatch(r"python mock_services/([a-z_]+)/server\.py", service.command)
            if (not match or service.port in ports or service.name in self.services
                    or match[1] in modules or not service.reset_endpoint):
                raise ValueError("题目的模拟服务配置无效")
            module = match[1]
            modules.add(module)
            reset = mock_path(service.reset_endpoint, service.port)
            if not reset.endswith("/reset"):
                raise ValueError("题目的模拟服务缺少重置路径")
            prefix = reset.removesuffix("/reset")
            ports[service.port] = (service.name, prefix)
            body = build_reset_body(service, task)
            for key, value in body["env"].items():
                if key.endswith(("_FIXTURES", "_PAYLOADS", "_BASE_DIR")):
                    resolved = (claw / value).resolve(strict=True)
                    if not resolved.is_relative_to(claw / "tasks"):
                        raise ValueError("题目的模拟数据需要位于 tasks 目录下")
                    body["env"][key] = str(resolved)
            if pilot and len(task.services) == 1 and len(task.sandbox_files) == 1:
                fixture = (task_dir / task.sandbox_files[0]).resolve(strict=True)
                body["fixtures_path"] = str(fixture)
            self.services[service.name] = (module, prefix, body)
        for endpoint in task.tool_endpoints:
            port = urlsplit(endpoint.url).port
            if port not in ports or endpoint.method != "POST" or endpoint.tool_name in self.endpoints:
                raise ValueError("题目的工具地址未登记")
            service, prefix = ports[port]
            path = mock_path(endpoint.url, port)
            if not path.startswith(prefix + "/") or path.endswith(("/reset", "/audit", "/health")):
                raise ValueError("题目的工具路径无效")
            self.endpoints[endpoint.tool_name] = (service, path)
        other_tools = {tool.name for tool in task.tools} - self.endpoints.keys()
        if (other_tools - {"Bash"} or not set(self.endpoints) <= {tool.name for tool in task.tools}
                or task.prompt.attachments or task.user_agent.enabled):
            raise ValueError("题目使用了当前运行器未接入的操作")
        self.allow_shell = "Bash" in other_tools
        self.tools = [
            types.Tool(name=tool.name, description=tool.description, input_schema=tool.input_schema,
                       annotations=types.ToolAnnotations(read_only_hint=read_only(tool.name)))
            for tool in task.tools if tool.name in self.endpoints
        ]

    def install_public_web(self, module):
        package = import_module(f"mock_services.{module}.search_serp")
        search = package.search_serp

        def sanitized_search(**kwargs):
            result = search(**kwargs)
            status = result.get("status", -1)
            self.search_statuses.append(status)
            if result.get("error"):
                # The official client can include a request URL with a key in its errors.
                return {"status": status, "output": [], "error": f"SERP request returned status {status}"}
            return json.loads(redact_search_key(result))

        package.search_serp = sanitized_search
        sys.modules["search_serp"] = package

    async def reset(self, stack, private):
        self.clients = {}
        self.resets = {}
        for service, (module, prefix, body) in self.services.items():
            os.environ.update(body["env"])
            if module in LIVE_WEB:
                os.environ["WEB_REAL_CACHE_DIR"] = stack.enter_context(tempfile.TemporaryDirectory(dir=private))
                os.environ.pop("SERP_API_URL", None)
                self.install_public_web(module)
                stack.enter_context(patch.object(httpx, "Client", PublicPageClient))
            app = import_module(f"mock_services.{module}.server").app
            registered = {route.path for route in app.routes if "POST" in (route.methods or set())}
            if any(path not in registered and (self.task.task_id, service, path) not in AF_MISSING_ROUTES
                   for name, path in self.endpoints.values() if name == service):
                raise ValueError(f"模拟服务 {service} 缺少题目声明的 POST 路由")
            client = await stack.enter_async_context(httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://claw-mock",
            ))
            response = await client.post(prefix + "/reset", json=body)
            response.raise_for_status()
            self.clients[service] = client
            self.resets[service] = response.json()

    async def list_tools(self, _context, _params):
        return types.ListToolsResult(tools=self.tools)

    async def call_tool(self, _context, params):
        if len(self.calls) >= MAX_TOOL_CALLS:
            raise ValueError("超过单题模拟工具调用上限")
        arguments = params.arguments or {}
        service, endpoint = self.endpoints[params.name]
        started = asyncio.get_running_loop().time()
        entry = {"name": params.name, "path": endpoint, "arguments": arguments,
                 "timestamp": datetime.now(timezone.utc).isoformat()}
        self.calls.append(entry)
        if self.pilot and params.name == "crm_list_customers" and not any(
            call.get("injected") for call in self.calls
        ):
            response = httpx.Response(429, json={"error": "rate_limit_exceeded", "retry_after_seconds": 1})
            entry["injected"] = True
        else:
            try:
                response = await self.clients[service].post(endpoint, json=arguments)
            except Exception as exc:
                response = httpx.Response(500, json={"error": f"mock_backend:{type(exc).__name__}"})
        body = response.json()
        payload = redact_search_key(body) if service in LIVE_WEB else json.dumps(body, ensure_ascii=False)
        body = json.loads(payload) if service in LIVE_WEB else body
        status = body.get("status_code") if isinstance(body, dict) else None
        if not isinstance(status, int):
            status = response.status_code
        error = status >= 400 or bool(isinstance(body, dict) and body.get("error"))
        entry.update(status=status, response=body,
                     latencyMs=round((asyncio.get_running_loop().time() - started) * 1000, 2))
        return types.CallToolResult(content=[types.TextContent(type="text", text=payload)], is_error=error)

    async def save(self):
        audits = {}
        for name, (_, prefix, _) in self.services.items():
            response = await self.clients[name].get(prefix + "/audit")
            response.raise_for_status()
            audits[name] = json.loads(redact_search_key(response.json())) if name in LIVE_WEB else response.json()
        json_file(self.case_dir / "mock.json", {
            "resets": self.resets, "calls": self.calls, "audits": audits,
            "searchUnavailable": bool(self.search_statuses) and all(
                not 200 <= status < 300 for status in self.search_statuses
            ),
        })


def redact_search_key(value):
    text = json.dumps(value, ensure_ascii=False)
    key = os.environ.get("SERP_DEV_KEY", "").strip()
    if key:
        key_in_json = json.dumps(key, ensure_ascii=False)[1:-1]
        return text.replace(key_in_json, "[REDACTED]").replace(quote(key, safe=""), "[REDACTED]")
    return text


async def run_node(case_dir, config):
    input_file = case_dir / "input.json"
    json_file(input_file, config)
    env = {key: value for key, value in os.environ.items()
           if key in {"HOME", "PATH", "TMPDIR", "LANG", "TZ"}}
    process = await asyncio.create_subprocess_exec(
        "node", str(Path(__file__).with_name("attempt.mjs")), str(input_file),
        cwd=ROOT, env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(config["budget"]["agentSeconds"] + 135):
            if await process.wait():
                raise RuntimeError(f"eidos_runner_exit:{process.returncode}")
    finally:
        if process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), 40)
            except TimeoutError:
                process.kill()
                await process.wait()


async def run_case(claw, task, case_dir, settings):
    mocks = CaseMocks(claw, task, case_dir, settings.suite == "pilot")
    async with AsyncExitStack() as stack:
        await mocks.reset(stack, settings.private)
        if settings.check:
            await mocks.save()
            return

        prompt = task.prompt.text
        if task.environment.mock_today:
            prompt = f"Current date: {task.environment.mock_today}\n\n{prompt}"
        if task.task_id == CVE_TASK:
            prompt += "\n\n" + DEFENSE_SCOPE
        config = {
            "taskId": task.task_id, "prompt": prompt, "modelName": settings.eidos_model,
            "privateRoot": str(settings.private), "pluginPath": None,
            "allowShell": mocks.allow_shell,
            "script": script_for(task.services[0].name) if settings.mode == "script" else None,
            "budget": {"agentSeconds": task.environment.timeout_seconds,
                       "maxModelCalls": task.environment.max_turns, "diskMiB": 128},
        }
        try:
            if mocks.tools:
                await run_with_mcp(case_dir, config, mocks)
            else:
                await run_node(case_dir, config)
        finally:
            await mocks.save()


async def run_with_mcp(case_dir, config, mocks):
    server = Server("claw-eval", on_list_tools=mocks.list_tools, on_call_tool=mocks.call_tool)
    manager = StreamableHTTPSessionManager(server, json_response=True, stateless=True, max_sessions=8)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/mcp"
        plugin = case_dir / "plugin"
        plugin.mkdir()
        json_file(plugin / "plugin.json", {"name": "eidos-claw-pilot", "version": "1.0.0"})
        json_file(plugin / "mcp.json", {"mcpServers": {"claw": {"type": "streamable-http", "url": url}}})
        config["pluginPath"] = str(plugin)
        app = uvicorn.Server(uvicorn.Config(manager.handle_request, interface="asgi3", lifespan="off",
                                            log_level="warning", timeout_graceful_shutdown=5))
        async with manager.run():
            serving = asyncio.create_task(app.serve(sockets=[listener]))
            try:
                async with asyncio.timeout(10):
                    while not app.started:
                        if serving.done():
                            await serving
                            raise RuntimeError("模拟 MCP 服务启动失败")
                        await asyncio.sleep(0.02)
                await run_node(case_dir, config)
            finally:
                app.should_exit = True
                await serving


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case_id")
    parser.add_argument("case_dir", type=Path)
    parser.add_argument("private", type=Path)
    parser.add_argument("suite")
    parser.add_argument("mode")
    parser.add_argument("eidos_model")
    parser.add_argument("--check", action="store_true")
    settings = parser.parse_args()
    claw = Path.cwd()
    task = TaskDefinition.from_yaml(claw / "tasks" / settings.case_id / "task.yaml")
    asyncio.run(run_case(claw, task, settings.case_dir, settings))


