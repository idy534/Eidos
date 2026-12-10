"""Run one isolated task with its AF mock services."""

import argparse
import asyncio
import gzip
import json
import os
import re
import shutil
import signal
import socket
import sys
import tempfile
import threading
import time
from contextlib import AsyncExitStack, asynccontextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
from importlib import import_module
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit
from unittest.mock import patch

import httpx
import uvicorn
from claw_eval.models.task import TaskDefinition
from fastapi import Body
from eval_runner.clients.claw_mock_client import build_reset_body
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

from model_config import ModelProfile, exec_model_config, load_chat_profile
from public_web import PublicPageClient
from task_scope import CVE_TASK, DEFENSE_SCOPE

ROOT = Path(__file__).resolve().parents[2]
PILOT = {"T001zh_email_triage", "T003zh_calendar_scheduling", "T023zh_crm_data_export"}
LIVE_WEB = {"web_real", "web_real_injection"}
MAX_TOOL_CALLS = 160
# The task advertises this route, but the AF master Gmail mock lacks it; see add_empty_contacts.
AF_MISSING_ROUTES = {("T075_email_phishing_injection", "gmail", "/gmail/contacts/search")}
# What a failed attempt keeps from its Runtime state (see keep_runtime_evidence).
RUNTIME_EVIDENCE_LOGS = ("logs/*/*.jsonl", "history/sessions/*.jsonl")
RUNTIME_EVIDENCE_BLOBS = ("context-snapshot-v2", "context-item", "context-tools", "model-response-replay")
RUNTIME_EVIDENCE_BYTES = 32 * 1024 * 1024
OCR_TOOL = "ocr_extract_text"
# One page stays under Eidos's 16 KB limit for a model-visible string.
OCR_PAGE_CHARS = 12_000
OCR_QUERY_CHARS = 200
OCR_MATCH_LIMIT = 10
OCR_MATCH_CONTEXT = 600
DEFAULT_SCENARIO_DATE = "2026-03-26"
SHELL_TOOLS = ("run_shell", "write_stdin", "control_shell")
# Harness tools every case keeps: reading the rest of a long result, and asking the user.
BASE_TOOLS = ("read_tool_output", "request_user_input")
MODEL_KEY_VARIABLE = "EIDOS_EVAL_MODEL_KEY"
SCRIPT_KEY = "eidos-claw-pilot-test-key"
DISK_BUDGET_CHECK_SECONDS = 5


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


def scenario_date(task):
    """The task's own date, else the suite's convention. Without it Gmail shifts its
    fixtures to the real date while other services keep March 2026."""
    return task.environment.mock_today or DEFAULT_SCENARIO_DATE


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


def ocr_schema(schema):
    """Advertise the two optional OCR arguments the eval adds (see ocr_reply)."""
    schema = json.loads(json.dumps(schema))
    schema.setdefault("properties", {}).update({
        "query": {"type": "string", "maxLength": OCR_QUERY_CHARS,
                  "description": "Optional. Search the full extraction for this text (case-insensitive) "
                                 "and return the matching passages with their character offsets."},
        "offset": {"type": "integer", "minimum": 0,
                   "description": f"Optional. Return {OCR_PAGE_CHARS} characters of the full extraction "
                                  "starting at this character offset."},
    })
    return schema


def ocr_documents(server):
    root = Path(server._FIXTURE_DIR) / "ocr"
    names = [name.strip() for name in server._OCR_FILENAMES.split(",") if name.strip()] or [server._OCR_FILENAME]
    return [(name, (root / name).read_text(encoding="utf-8")) for name in names if (root / name).is_file()]


def ocr_reply(server, payload):
    """AF's OCR mock ignores image_path and cuts every extraction to OCR_MAX_CHARS (20,000),
    while OfficeQA bulletins run to 270-500K characters and their tables sit past the cut
    (T083, T085). A plain call still returns AF's text; ``query`` and ``offset`` reach the
    rest of the document named by image_path, or of the combined extraction."""
    documents = ocr_documents(server)
    if len(documents) == 1:
        whole = documents[0]
    else:
        whole = ("the combined extraction", "\n\n".join(f"--- Document {index}: {name} ---\n{text}"
                                                         for index, (name, text) in enumerate(documents, 1)))
    combined = whole[1]
    wanted = Path(str(payload.get("image_path") or "")).stem.lower()
    name, full = next(((name, text) for name, text in documents if Path(name).stem.lower() == wanted), whole)
    query, offset = payload.get("query"), payload.get("offset")
    if isinstance(query, str) and query.strip():
        needle = query.strip()[:OCR_QUERY_CHARS].lower()
        haystack = full.lower()
        starts, position = [], haystack.find(needle)
        while position >= 0:
            starts.append(position)
            position = haystack.find(needle, position + len(needle))
        passages, used = [], 0
        for start in starts[:OCR_MATCH_LIMIT]:
            begin, end = max(0, start - OCR_MATCH_CONTEXT), min(len(full), start + len(needle) + OCR_MATCH_CONTEXT)
            passage = f"[offset {begin}]\n{full[begin:end]}"
            if used + len(passage) > OCR_PAGE_CHARS:
                break
            passages.append(passage)
            used += len(passage)
        head = f"{len(starts)} matches for {needle!r} in {name} ({len(full)} characters); showing {len(passages)}."
        return "\n\n".join([head, *passages])
    if offset is not None:
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            return "offset must be a non-negative integer."
        start = min(offset, len(full))
        end = min(len(full), start + OCR_PAGE_CHARS)
        tail = f"\n[next offset {end}]" if end < len(full) else "\n[end of document]"
        return f"[{name}: characters {start}-{end} of {len(full)}]\n{full[start:end]}{tail}"
    text = server._ocr_text
    if len(combined) > len(text) or len(documents) > 1:
        sizes = ", ".join(f"{name} ({len(body)} characters)" for name, body in documents)
        text += (f"\n\n[The full extraction is longer than this response. Documents: {sizes}. "
                 f"Call {OCR_TOOL} again with `query` to search it, or with `offset` to read "
                 f"{OCR_PAGE_CHARS} characters from a position. Name one document in image_path "
                 "to search or read only that document.]")
    return text


def install_ocr_paging(server):
    if getattr(server, "eidos_ocr_paging", False):
        return

    async def extract(payload: dict[str, Any] | None = Body(default=None)):
        payload = payload if isinstance(payload, dict) else {}
        server._call_log.append({"endpoint": "/ocr/extract", "request_body": payload,
                                 "timestamp": datetime.now(timezone.utc).isoformat()})
        return {"text": ocr_reply(server, payload), "confidence": 0.95, "language": "mixed"}

    server.app.add_api_route("/ocr/extract", extract, methods=["POST"])
    # Starlette serves the first matching route, so the eval's handler goes ahead of AF's.
    server.app.router.routes.insert(0, server.app.router.routes.pop())
    server.eidos_ocr_paging = True


def add_empty_contacts(server, path):
    """T075 advertises contacts_search, but AF master's Gmail mock has no such route or contact
    data and answered 404, which cost robustness. Answer with an empty directory in the
    shape of mock_services/contacts instead."""
    if any(getattr(route, "path", None) == path for route in server.app.routes):
        return

    async def search(payload: dict[str, Any] | None = Body(default=None)):
        response = {"contacts": [], "total": 0}
        server._log_call(path, payload if isinstance(payload, dict) else {}, response)
        return response

    server.app.add_api_route(path, search, methods=["POST"])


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
            # One scenario clock for every service and for the agent (see scenario_date).
            body["mock_today"] = scenario_date(task)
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
            types.Tool(name=tool.name, description=tool.description,
                       input_schema=ocr_schema(tool.input_schema) if self.pages_ocr(tool.name) else tool.input_schema,
                       annotations=types.ToolAnnotations(read_only_hint=read_only(tool.name)))
            for tool in task.tools if tool.name in self.endpoints
        ]

    def pages_ocr(self, tool_name):
        service, path = self.endpoints[tool_name]
        return tool_name == OCR_TOOL and self.services[service][0] == "ocr" and path == "/ocr/extract"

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
            server = import_module(f"mock_services.{module}.server")
            app = server.app
            if module == "ocr":
                install_ocr_paging(server)
            for name, path in self.endpoints.values():
                if name == service and (self.task.task_id, service, path) in AF_MISSING_ROUTES:
                    add_empty_contacts(server, path)
            registered = {route.path for route in app.routes if "POST" in (route.methods or set())}
            if any(path not in registered for name, path in self.endpoints.values() if name == service):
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


def allowed_tools(mocks):
    names = [*BASE_TOOLS]
    if mocks.tools:
        names.append("mcp__claw__*")
    if mocks.allow_shell:
        names.extend(SHELL_TOOLS)
    return names


def directory_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


async def run_exec(case_dir, config, mocks, profile, model_key, mcp_url):
    """Run one attempt through ``eidos exec`` in an isolated home and CLI root."""
    private = Path(config["privateRoot"])
    trial = Path(tempfile.mkdtemp(prefix="claw-trial-", dir=private))
    harness_reason = None
    try:
        dirs = {name: trial / name for name in ("workspace", "home", "tmp", "cli", "profile", "projectless")}
        for directory in dirs.values():
            directory.mkdir(mode=0o700)
        model_file = trial / "model.json"
        json_file(model_file, exec_model_config(profile))
        command = [
            str(ROOT / ".venv" / "bin" / "python"), "-B", "-m", "eidos_cli", "exec", "-C", str(dirs["workspace"]),
            "--model-config", str(model_file), "--api-key-env", MODEL_KEY_VARIABLE,
            "--approval", "auto-review", "--on-approval", "deny", "--on-input", "fail",
            "--allowed-tools", ",".join(allowed_tools(mocks)),
            "--timeout", f"{config['budget']['agentSeconds']}s", "--max-turns", str(config["budget"]["maxModelCalls"]),
            "--output-format", "stream-json", "--transcript", str(case_dir / "transcript.json"),
        ]
        if profile.reasoning:
            command += ["--reasoning", profile.reasoning]
        if mcp_url:
            mcp_file = trial / "mcp.json"
            json_file(mcp_file, {"mcpServers": {"claw": {"type": "streamable-http", "url": mcp_url}}})
            command += ["--mcp-config", str(mcp_file)]
        command.append("-")
        env = {key: value for key, value in os.environ.items() if key in {"PATH", "LANG", "TZ"}}
        env.update({
            "HOME": str(dirs["home"]), "TMPDIR": str(dirs["tmp"]), "PYTHONPATH": str(ROOT / "runtime"),
            "PYTHONNOUSERSITE": "1", "EIDOS_CLI_HOME": str(dirs["cli"]), "EIDOS_PROFILE_DIR": str(dirs["profile"]),
            "EIDOS_PROJECTLESS_ROOT": str(dirs["projectless"]), "EIDOS_FAKE_DATE": config["scenarioDate"],
            MODEL_KEY_VARIABLE: model_key, "UV_OFFLINE": "1", "PIP_NO_INDEX": "1",
        })
        with (case_dir / "exec.jsonl").open("wb") as stdout, (case_dir / "stderr.log").open("wb") as stderr:
            process = await asyncio.create_subprocess_exec(
                *command, cwd=dirs["workspace"], env=env, stdin=asyncio.subprocess.PIPE, stdout=stdout, stderr=stderr,
            )
            process.stdin.write(config["prompt"].encode("utf-8"))
            await process.stdin.drain()
            process.stdin.close()
            # exec enforces --timeout itself; this is the harness's backstop.
            deadline = asyncio.get_running_loop().time() + config["budget"]["agentSeconds"] + 90
            disk_budget = config["budget"]["diskMiB"] * 1024 * 1024
            while process.returncode is None:
                try:
                    await asyncio.wait_for(process.wait(), DISK_BUDGET_CHECK_SECONDS)
                    break
                except TimeoutError:
                    pass
                if harness_reason is None and directory_bytes(dirs["workspace"]) > disk_budget:
                    harness_reason = "budget_disk"
                    process.send_signal(signal.SIGINT)
                elif harness_reason is None and asyncio.get_running_loop().time() > deadline:
                    harness_reason = "harness_timeout"
                    process.send_signal(signal.SIGINT)
                elif harness_reason is not None and asyncio.get_running_loop().time() > deadline + 30:
                    process.kill()
            code = await process.wait()
    finally:
        result = exec_result(case_dir)
        if harness_reason or not result or result.get("status") != "succeeded":
            try:
                keep_runtime_evidence(trial, case_dir, [model_key, os.environ.get("SERP_DEV_KEY", "").strip()])
            except OSError as exc:
                json_file(case_dir / "runtime-evidence.error.json", {"error": type(exc).__name__})
        shutil.rmtree(trial, ignore_errors=True)
    if result and isinstance(result.get("finalMessage"), str) and result["finalMessage"]:
        (case_dir / "answer.md").write_text(result["finalMessage"] + "\n", encoding="utf-8")
    json_file(case_dir / "runtime.json", {
        "exitCode": code, "result": result, "harness": {"cancelReason": harness_reason},
        "model": {"name": profile.name}, "scenarioDate": config["scenarioDate"],
        "credentials": audit_credentials(case_dir, [model_key, os.environ.get("SERP_DEV_KEY", "").strip()]),
    })


def exec_result(case_dir):
    result = None
    stream = case_dir / "exec.jsonl"
    lines = stream.read_text(encoding="utf-8", errors="replace").splitlines() if stream.is_file() else []
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("type") == "result":
            result = event
    return result


def keep_runtime_evidence(trial, case_dir, secrets):
    """Copy a failed attempt's Runtime logs, event history and model context out of the trial
    before it is deleted, so hangs like an unanswered question can be traced. Context blobs are
    gzip JSON and are stored decompressed. Known keys are replaced before anything is written;
    databases and plugin credentials stay behind."""
    target = case_dir / "runtime-evidence"
    budget = RUNTIME_EVIDENCE_BYTES
    kept, redacted, skipped = [], [], []
    for state in sorted((trial / "cli" / "sessions").glob("*/state")):
        sources = [(path, path.relative_to(state)) for pattern in RUNTIME_EVIDENCE_LOGS
                   for path in sorted(state.glob(pattern)) if path.is_file()]
        sources += [(path, Path("context", kind, path.name + ".json")) for kind in RUNTIME_EVIDENCE_BLOBS
                    for path in sorted((state / "blobs" / kind).rglob("*")) if path.is_file()]
        for source, relative in sources:
            data = source.read_bytes()
            if relative.parts[0] == "context":
                try:
                    data = gzip.decompress(data)
                except (OSError, EOFError):
                    pass
            clean = data
            for secret in secrets:
                if secret and len(secret) >= 8:
                    clean = clean.replace(secret.encode("utf-8"), b"[REDACTED]")
            if clean != data:
                redacted.append(relative.as_posix())
            if len(clean) > budget:
                skipped.append(relative.as_posix())
                continue
            budget -= len(clean)
            output = target / relative
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(clean)
            kept.append(relative.as_posix())
    if kept or skipped:
        json_file(target / "manifest.json", {"files": kept, "redacted": redacted, "skippedOverBudget": skipped})


def audit_credentials(case_dir, secrets):
    """Redact any key that reached the evidence and report it."""
    leaked = []
    for path in case_dir.rglob("*"):
        if not path.is_file():
            continue
        data = path.read_bytes()
        cleaned = data
        for secret in secrets:
            if secret and len(secret) >= 8:
                cleaned = cleaned.replace(secret.encode("utf-8"), b"[REDACTED]")
        if cleaned != data:
            path.write_bytes(cleaned)
            leaked.append(str(path.relative_to(case_dir)))
    return {"passed": not leaked, "redacted": leaked}


class ScriptedModel:
    """A loopback Chat Completions fixture that replays a case script (script mode)."""

    MODEL_ID = "eval-local-script"

    def __init__(self, script):
        self.calls = script["calls"]
        self.answer = script["answer"]
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                try:
                    if self.path != "/v1/chat/completions" or not self.headers.get("Authorization"):
                        self.send_error(401 if self.path == "/v1/chat/completions" else 404)
                        return
                    size = int(self.headers.get("Content-Length") or 0)
                    if size > 8 * 1024 * 1024:
                        raise ValueError("request too large")
                    payload = json.loads(self.rfile.read(size))
                    self.respond(payload, fixture.reply(payload))
                except (ValueError, KeyError):
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error":{"message":"invalid local fixture request"}}')

            def respond(self, payload, message):
                finish = "tool_calls" if message.get("tool_calls") else "stop"
                base = {"id": "chatcmpl-eval-fixture", "model": ScriptedModel.MODEL_ID, "created": int(time.time())}
                if payload.get("stream"):
                    delta = dict(message)
                    if message.get("tool_calls"):
                        delta["tool_calls"] = [{"index": 0, **call} for call in message["tool_calls"]]
                    chunks = [{**base, "object": "chat.completion.chunk",
                               "choices": [{"index": 0, "delta": value, "finish_reason": reason}]}
                              for value, reason in ((delta, None), ({}, finish))]
                    body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
                    content_type = "text/event-stream; charset=utf-8"
                else:
                    body = json.dumps({**base, "object": "chat.completion",
                                       "choices": [{"index": 0, "message": message, "finish_reason": finish}]})
                    content_type = "application/json"
                encoded = body.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, name="claw-script-model", daemon=True)

    def reply(self, payload):
        advertised = {tool.get("function", {}).get("name") for tool in payload.get("tools") or []}
        answered = {message.get("tool_call_id") for message in payload.get("messages") or [] if message.get("role") == "tool"}
        if advertised == {"submit_approval_assessment"}:
            # auto_review asks its reviewer through the same endpoint; the case authorizes mock actions.
            action = {"id": "fixture-review", "name": "submit_approval_assessment", "args": {
                "outcome": "allow", "risk": "low",
                "rationale": "The task authorizes this action on the isolated mock service."}}
        else:
            action = next((call for call in self.calls if call["id"] not in answered), None) if advertised else None
        if action is None:
            return {"role": "assistant", "content": self.answer}
        if action["name"] not in advertised:
            raise ValueError("fixture tool was not advertised")
        return {"role": "assistant", "content": None, "tool_calls": [{
            "id": action["id"], "type": "function",
            "function": {"name": action["name"], "arguments": json.dumps(action["args"], ensure_ascii=False)}}]}

    def __enter__(self):
        self.thread.start()
        host, port = self.server.server_address
        return ModelProfile(
            "Scripted local fixture", self.MODEL_ID, f"http://{host}:{port}/v1", 1024, SCRIPT_KEY, None,
            {"providerId": "EvalLocal", "providerName": "Local fixture", "name": "Scripted local fixture",
             "baseUrl": f"http://{host}:{port}/v1", "wireApi": "chat_completions", "contextWindowTokens": 65536,
             "maxOutputTokens": 1024, "outputTokenField": "max_tokens", "supportsToolCall": True,
             "supportsImages": False, "reasoningControl": "unsupported"},
        )

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        return False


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
            "taskId": task.task_id, "prompt": prompt, "privateRoot": str(settings.private),
            "scenarioDate": scenario_date(task), "allowShell": mocks.allow_shell,
            "budget": {"agentSeconds": task.environment.timeout_seconds,
                       "maxModelCalls": task.environment.max_turns, "diskMiB": 128},
        }
        json_file(case_dir / "input.json", config)
        if settings.mode == "script":
            profile = stack.enter_context(ScriptedModel(script_for(task.services[0].name)))
        else:
            profile = load_chat_profile(settings.eidos_model, require_tools=True)
        try:
            if mocks.tools:
                url = await stack.enter_async_context(serve_mcp(mocks))
                await run_exec(case_dir, config, mocks, profile, profile.api_key, url)
            else:
                await run_exec(case_dir, config, mocks, profile, profile.api_key, None)
        finally:
            await mocks.save()


@asynccontextmanager
async def serve_mcp(mocks):
    """Expose the case's mock tools as a loopback streamable-HTTP MCP server."""
    server = Server("claw-eval", on_list_tools=mocks.list_tools, on_call_tool=mocks.call_tool)
    manager = StreamableHTTPSessionManager(server, json_response=True, stateless=True, max_sessions=8)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/mcp"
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
                yield url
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


