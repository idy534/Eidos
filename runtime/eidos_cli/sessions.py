"""``eidos sessions``, ``eidos models`` and ``eidos doctor``."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import time

from eidos_cli.errors import CliError, ExitCode
from eidos_cli.host import HostOptions, SessionHost, client_version
from eidos_cli.paths import cli_root, iter_session_directories, profile_directory


def _age(milliseconds: object) -> str:
    if not isinstance(milliseconds, int):
        return "-"
    seconds = max(0, int(time.time() - milliseconds / 1000))
    for size, unit in ((86400, "天"), (3600, "小时"), (60, "分钟")):
        if seconds >= size:
            return f"{seconds // size} {unit}前"
    return "刚刚"


def list_sessions(*, workspace: Path | None, as_json: bool) -> int:
    rows = []
    for entry in iter_session_directories(cli_root()):
        meta = entry.read_meta()
        if workspace is not None and meta.get("workspace") != str(workspace):
            continue
        rows.append({
            "key": entry.key,
            "running": entry.lock.held_elsewhere(),
            "workspace": meta.get("workspace"),
            "title": meta.get("title") or meta.get("lastPrompt") or "",
            "model": meta.get("model"),
            "lastStatus": meta.get("lastStatus"),
            "updatedAt": meta.get("updatedAt"),
        })
    rows.sort(key=lambda row: row["updatedAt"] if isinstance(row["updatedAt"], int) else 0, reverse=True)
    if as_json:
        sys.stdout.write(json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
        return 0
    if not rows:
        sys.stdout.write("没有会话。" + ("（只列出当前目录的会话，加 --all 查看全部。）" if workspace else "") + "\n")
        return 0
    for row in rows:
        state = "运行中" if row["running"] else str(row["lastStatus"] or "-")
        title = str(row["title"]).replace("\n", " ")[:60]
        where = "" if workspace else f"  {row['workspace']}"
        sys.stdout.write(f"{row['key']}  {_age(row['updatedAt']):>8}  {state:<10} {title}{where}\n")
    return 0


def _probe_host() -> SessionHost:
    host = SessionHost(HostOptions(workspace=Path.cwd(), ephemeral=True, allow_no_shell=True))
    return host


def list_models(*, as_json: bool) -> int:
    host = _probe_host()
    try:
        host.open_runtime_only()
        configured = host.request("model/list", {})
        presets = host.request("model/presets", {})
    except CliError as error:
        sys.stderr.write(f"eidos models：{error}\n")
        return int(error.code)
    finally:
        host.close()
    models = [entry for entry in configured.get("models", []) if isinstance(entry, dict)]
    catalog = [
        {"provider": provider.get("id"), "id": model.get("id"), "name": model.get("name")}
        for provider in presets.get("providers", []) if isinstance(provider, dict)
        for model in provider.get("models", []) if isinstance(model, dict)
    ]
    if as_json:
        sys.stdout.write(json.dumps({
            "configured": [{key: entry.get(key) for key in ("id", "name", "vendor", "provider", "modelId")} for entry in models],
            "defaultModelId": configured.get("defaultModelId"), "catalog": catalog,
        }, ensure_ascii=False, indent=2) + "\n")
        return 0
    sys.stdout.write(f"已配置（来自 {profile_directory()}，只读）：\n")
    if not models:
        sys.stdout.write("  （无）\n")
    default = configured.get("defaultModelId")
    for entry in models:
        marker = "*" if entry.get("id") == default else " "
        sys.stdout.write(f" {marker} {entry.get('id')}  {entry.get('name')}  [{entry.get('vendor')}]\n")
    sys.stdout.write("\n内置目录（配合 -m <ID> --api-key-env <环境变量名> 使用）：\n")
    for entry in catalog:
        sys.stdout.write(f"   {entry['id']}  {entry['name']}  [{entry['provider']}]\n")
    return 0


def doctor() -> int:
    lines = [
        f"CLI 版本：{client_version()}",
        f"Python：{sys.executable}",
        f"Profile：{profile_directory()}",
        f"CLI 目录：{cli_root()}",
    ]
    host = _probe_host()
    code = ExitCode.OK
    started = time.monotonic()
    try:
        host.open_runtime_only()
        lines.append(f"Runtime：{host.runtime_version}，启动 {time.monotonic() - started:.1f} 秒")
        lines.append("Shell 沙盒：" + ("可用" if host.shell_available else "不可用（Seatbelt 自检失败）"))
        configured = host.request("model/list", {})
        count = len(configured.get("models", [])) if isinstance(configured.get("models"), list) else 0
        lines.append(f"已配置模型：{count} 个" + (f"，默认 {configured.get('defaultModelId')}" if count else ""))
        if not host.shell_available:
            code = ExitCode.UNAVAILABLE
    except CliError as error:
        lines.append(f"Runtime 不可用：{error}")
        code = error.code
    finally:
        host.close()
    sys.stdout.write("\n".join(lines) + "\n")
    return int(code)
