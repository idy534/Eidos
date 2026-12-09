"""Executable architecture rules that used to live as prose in AGENTS.md.

Each test states one rule. Existing exceptions are frozen in
`architecture_baseline.json`: a count may go down, never up, and new files get
no exception. When you remove an exception, lower the baseline in the same
change. Do not raise a baseline to make a test pass; fix the code instead.
"""

from __future__ import annotations

import ast
import hashlib
import json
import re
import sys
import tempfile
import tomllib
from collections import Counter
from functools import cache
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PACKAGE = REPO / "runtime" / "eidos_runtime"
TESTS = REPO / "runtime" / "tests"
BASELINE = json.loads((TESTS / "architecture_baseline.json").read_text(encoding="utf-8"))

BANNED_FRAMEWORKS = {
    # Eidos owns its loop, state machine and persistence (no framework takes them over).
    "langgraph", "langchain", "temporalio", "prefect", "celery", "dbos", "transitions",
    "sqlalchemy",
}


@cache
def _sources() -> dict[str, ast.Module]:
    trees: dict[str, ast.Module] = {}
    for path in sorted(PACKAGE.rglob("*.py")):
        relative = path.relative_to(PACKAGE).as_posix()
        if relative.startswith("resources/"):
            continue  # Shipped Skill and Plugin scripts run outside the Runtime process.
        trees[relative] = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    return trees


def _imports(relative: str, tree: ast.Module) -> list[str]:
    names: list[str] = []
    package = ["eidos_runtime", *Path(relative).with_suffix("").parts]
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = package[: len(package) - node.level]
                names.append(".".join([*base, node.module] if node.module else base))
            else:
                names.append(node.module or "")
    return names


def _layer_imports(layer: str) -> dict[str, list[str]]:
    return {
        relative: _imports(relative, tree)
        for relative, tree in _sources().items()
        if relative.startswith(f"{layer}/")
    }


def _first_party_layer(module: str) -> str | None:
    parts = module.split(".")
    return parts[1] if parts[0] == "eidos_runtime" and len(parts) > 1 else None


def _calls(tree: ast.Module) -> list[ast.Call]:
    return [node for node in ast.walk(tree) if isinstance(node, ast.Call)]


def _call_name(call: ast.Call) -> str:
    func = call.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        prefix = func.value.id if isinstance(func.value, ast.Name) else ""
        return f"{prefix}.{func.attr}" if prefix else func.attr
    return ""


def _over_baseline(actual: Counter[str], key: str) -> dict[str, tuple[int, int]]:
    allowed: dict[str, int] = BASELINE[key]
    return {
        name: (count, allowed.get(name, 0))
        for name, count in actual.items()
        if count > allowed.get(name, 0)
    }


def test_domain_layer_has_no_io_or_outer_layer_imports() -> None:
    io_modules = {
        "sqlite3", "threading", "subprocess", "socket", "asyncio", "multiprocessing",
        "concurrent", "http", "urllib", "ssl", "selectors", "signal", "shutil", "tempfile",
        "os", "ctypes",
    }
    violations = []
    for relative, modules in _layer_imports("domain").items():
        for module in modules:
            top = module.split(".")[0]
            layer = _first_party_layer(module)
            if top == "eidos_runtime":
                if layer not in {"domain", "models"}:
                    violations.append(f"{relative}: {module}")
            elif top in io_modules or (top not in sys.stdlib_module_names and top != "pydantic"):
                violations.append(f"{relative}: {module}")
    assert not violations, (
        "domain/ expresses state, constraints and decisions only. Move I/O, SQL, threads, "
        "processes and drivers to application/, persistence/ or infrastructure/:\n"
        + "\n".join(violations)
    )


def test_infrastructure_does_not_import_business_layers() -> None:
    forbidden = {"application", "persistence", "protocol", "db", "runtime"}
    violations = [
        f"{relative}: {module}"
        for relative, modules in _layer_imports("infrastructure").items()
        for module in modules
        if _first_party_layer(module) in forbidden
    ]
    assert not violations, (
        "infrastructure/ implements mechanisms and must not decide approvals, state or "
        "business facts. Depend on domain/ ports instead:\n" + "\n".join(violations)
    )


def test_protocol_layer_runs_no_sql() -> None:
    violations = [
        relative
        for relative, modules in _layer_imports("protocol").items()
        if any(module.split(".")[0] == "sqlite3" for module in modules)
    ]
    assert not violations, (
        "protocol/ validates input and maps output; SQL belongs in persistence/:\n"
        + "\n".join(violations)
    )


def test_application_sqlite_use_does_not_spread() -> None:
    users = {
        relative
        for relative, modules in _layer_imports("application").items()
        if any(module.split(".")[0] == "sqlite3" for module in modules)
    }
    new = sorted(users - set(BASELINE["application_sqlite3"]))
    assert not new, (
        "application/ orchestrates use cases and must not run SQL. Add a repository method "
        "in persistence/ instead of importing sqlite3 in:\n" + "\n".join(new)
    )


def test_persistence_does_not_import_application_or_protocol() -> None:
    found = Counter(
        relative
        for relative, modules in _layer_imports("persistence").items()
        for module in modules
        if _first_party_layer(module) in {"application", "protocol"}
    )
    over = _over_baseline(found, "persistence_upward_imports")
    assert not over, (
        "persistence/ returns domain models; it must not depend on application/ or "
        f"protocol/ DTOs. New upward imports (actual, allowed): {over}"
    )


def test_no_framework_takes_over_the_runtime_core() -> None:
    violations = []
    for relative, tree in _sources().items():
        for module in _imports(relative, tree):
            if module.split(".")[0] in BANNED_FRAMEWORKS:
                violations.append(f"{relative}: {module}")
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.ImportFrom)
                and (node.module or "").startswith("pydantic_ai")
                and any(alias.name == "Agent" for alias in node.names)
            ):
                violations.append(f"{relative}: pydantic_ai Agent")
            if (
                isinstance(node, ast.Attribute)
                and node.attr == "Agent"
                and isinstance(node.value, ast.Name)
                and node.value.id == "pydantic_ai"
            ):
                violations.append(f"{relative}: pydantic_ai.Agent")
    project = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))
    for requirement in project["project"]["dependencies"]:
        name = re.split(r"[\[<>=!~; ]", requirement, maxsplit=1)[0].lower()
        if name in BANNED_FRAMEWORKS or name.replace("-", "_") in BANNED_FRAMEWORKS:
            violations.append(f"pyproject.toml: {requirement}")
    assert not violations, (
        "The durable loop, state machine, persistence and orchestration stay Eidos-owned. "
        "Pydantic AI may be used for its Model API only:\n" + "\n".join(violations)
    )


def test_cli_is_a_protocol_client() -> None:
    """eidos_cli reaches the Runtime over stdio only; neither package imports the other."""
    def absolute_imports(tree: ast.Module) -> list[tuple[int, str]]:
        found = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found.extend((node.lineno, alias.name) for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                found.append((node.lineno, node.module))
        return found

    violations = []
    for path in sorted((REPO / "runtime" / "eidos_cli").rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        violations.extend(
            f"eidos_cli/{path.name}:{line}: {name}"
            for line, name in absolute_imports(tree)
            if name.split(".")[0] == "eidos_runtime"
        )
    for relative, tree in _sources().items():
        violations.extend(
            f"{relative}:{line}: {name}"
            for line, name in absolute_imports(tree)
            if name.split(".")[0] == "eidos_cli"
        )
    assert not violations, (
        "The CLI is a JSON-RPC client of the Runtime, like Desktop. Speak the protocol "
        "instead of importing across the boundary:\n" + "\n".join(violations)
    )

def test_python_dependencies_come_from_pyproject_and_uv_lock() -> None:
    stray = sorted(
        path.relative_to(REPO).as_posix()
        for path in (REPO / "runtime").rglob("requirements*.txt")
        if "resources" not in path.parts
    )
    assert not stray, f"Declare Runtime dependencies in pyproject.toml + uv.lock only: {stray}"


def test_runtime_stdout_carries_protocol_only() -> None:
    writers = set(BASELINE["stdout_writers"])
    violations = []
    for relative, tree in _sources().items():
        for call in _calls(tree):
            if _call_name(call) == "print" and not any(
                keyword.arg == "file" for keyword in call.keywords
            ):
                violations.append(f"{relative}:{call.lineno}: print() to stdout")
        if relative in writers:
            continue
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Attribute)
                and node.attr in {"stdout", "__stdout__"}
                and isinstance(node.value, ast.Name)
                and node.value.id == "sys"
            ):
                violations.append(f"{relative}:{node.lineno}: sys.{node.attr}")
    assert not violations, (
        "Runtime stdout is the JSON-RPC channel. Log through `logging` or write to stderr:\n"
        + "\n".join(violations)
    )


def test_threads_have_owners_and_bounds() -> None:
    found: Counter[str] = Counter()
    unbounded = []
    for relative, tree in _sources().items():
        for call in _calls(tree):
            name = _call_name(call)
            if name in {"Thread", "threading.Thread"}:
                found[relative] += 1
            if name.endswith("ThreadPoolExecutor") and not (
                call.args or any(keyword.arg == "max_workers" for keyword in call.keywords)
            ):
                unbounded.append(f"{relative}:{call.lineno}")
    over = _over_baseline(found, "thread_call_sites")
    assert not over, (
        "Prefer AnyIO TaskGroup/CancelScope over new threads. A new thread needs an owner "
        f"that stops and joins it on shutdown. New thread sites (actual, allowed): {over}"
    )
    assert not unbounded, f"ThreadPoolExecutor needs an explicit max_workers: {unbounded}"


def test_runtime_never_imports_code_dynamically() -> None:
    dynamic = {"import_module", "importlib.import_module", "__import__", "exec",
               "spec_from_file_location", "util.spec_from_file_location", "runpy.run_path",
               "runpy.run_module"}
    violations = [
        f"{relative}:{call.lineno}: {_call_name(call)}"
        for relative, tree in _sources().items()
        for call in _calls(tree)
        if _call_name(call) in dynamic
    ]
    assert not violations, (
        "User Plugins and Skills run out of process; the Runtime never imports or executes "
        "their code in-process:\n" + "\n".join(violations)
    )


def test_new_pydantic_models_use_the_eidos_base() -> None:
    direct = set()
    for relative, tree in _sources().items():
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef) and any(
                (isinstance(base, ast.Name) and base.id == "BaseModel")
                or (isinstance(base, ast.Attribute) and base.attr == "BaseModel")
                for base in node.bases
            ):
                direct.add(f"{relative}::{node.name}")
    new = sorted(direct - set(BASELINE["direct_basemodel_subclasses"]))
    assert not new, (
        "Subclass eidos_runtime.models.base.EidosModel (or its Strict/Frozen variants) so "
        "models get extra='forbid', camelCase aliases and stable JSON. Direct BaseModel "
        "subclasses:\n" + "\n".join(new)
    )


def test_field_aliases_come_from_the_alias_generator() -> None:
    found: Counter[str] = Counter()
    for relative, tree in _sources().items():
        for call in _calls(tree):
            if _call_name(call) == "Field" and any(k.arg == "alias" for k in call.keywords):
                found[relative] += 1
    over = _over_baseline(found, "field_alias_calls")
    assert not over, (
        "EidosModel derives camelCase aliases; do not add Field(alias=...). "
        f"Files over their frozen count (actual, allowed): {over}"
    )


def test_json_rpc_methods_register_instead_of_branching() -> None:
    tree = _sources()["protocol/server.py"]
    branches = sum(
        1
        for node in ast.walk(tree)
        if isinstance(node, ast.Compare)
        and isinstance(node.left, ast.Name)
        and node.left.id == "method"
        and any(isinstance(op, ast.Eq) for op in node.ops)
    )
    allowed = BASELINE["server_method_branches"]
    assert branches <= allowed, (
        "Register new JSON-RPC methods in the Method Registry "
        f"(protocol/registry.py) instead of adding `method ==` branches: {branches} > {allowed}"
    )


def test_new_test_files_are_named_by_product_domain() -> None:
    legacy = re.compile(r"^test_(phase|r\d|p\d|hotfix|corrective)")
    names = {path.name for path in TESTS.glob("test_*.py") if legacy.match(path.name)}
    new = sorted(names - set(BASELINE["legacy_test_files"]))
    assert not new, (
        "Name tests after the product domain they cover, not an implementation phase: "
        + ", ".join(new)
    )


def test_schema_changes_bump_the_version() -> None:
    from eidos_runtime.db.schema import SCHEMA_VERSION
    from eidos_runtime.db.storage import SessionStore

    with tempfile.TemporaryDirectory() as directory:
        store = SessionStore(Path(directory) / "data")
        store.initialize()
        assert store.connection is not None
        rows = store.connection.execute(
            "SELECT type, name, tbl_name, COALESCE(sql, '') FROM sqlite_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
        ).fetchall()
        store.close()
    fingerprint = hashlib.sha256(
        "\n".join("|".join(" ".join(str(part).split()) for part in row) for row in rows).encode()
    ).hexdigest()
    pinned = BASELINE["schema_fingerprint"]
    assert (SCHEMA_VERSION, fingerprint) == (pinned["version"], pinned["sha256"]), (
        "The fresh SQLite schema changed. Bump SCHEMA_VERSION, add a migration with upgrade, "
        "failure-rollback and recovery tests, then pin the new version and fingerprint "
        f"in architecture_baseline.json: version={SCHEMA_VERSION} sha256={fingerprint}"
    )


def test_user_decided_concurrency_limits() -> None:
    from eidos_runtime.domain.collaboration import MAX_ACTIVE_AGENTS
    from eidos_runtime.domain.teams import MAX_ACTIVE_MEMBER_RUNS

    # User decision: at most 8 concurrent child Runs per parent Run and 8 member Runs per
    # Team. Both are scoped counts, never a Runtime-wide quota.
    assert (MAX_ACTIVE_AGENTS, MAX_ACTIVE_MEMBER_RUNS) == (8, 8)


def test_waits_wake_on_events_instead_of_fast_polling() -> None:
    found: Counter[str] = Counter()
    for relative, tree in _sources().items():
        for loop in ast.walk(tree):
            if not isinstance(loop, ast.While):
                continue
            for call in _calls(loop):
                if (
                    _call_name(call).split(".")[-1] == "sleep"
                    and call.args
                    and isinstance(call.args[0], ast.Constant)
                    and isinstance(call.args[0].value, (int, float))
                    and call.args[0].value < 0.05
                ):
                    found[relative] += 1
    over = _over_baseline(found, "fast_poll_sleeps")
    assert not over, (
        "A loop that sleeps under 50 ms is a busy poll. Wait on the cancel Event, an AnyIO "
        f"CancelScope or a task race instead. New fast polls (actual, allowed): {over}"
    )
