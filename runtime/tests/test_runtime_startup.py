"""Startup performance invariants, lazy-import boundaries, and Windows fast-path safety tests."""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

import pytest

from eidos_runtime.extensions.skills import SkillReadError
from eidos_runtime.infrastructure.runtime_dependencies import (
    RuntimeDependencyCatalog,
    RuntimeDependencyCatalogError,
)
from eidos_runtime.model.client import ScriptedModel
from eidos_runtime.models.runtime_dependencies import validate_windows_resource_path
from eidos_runtime.protocol.server import RuntimeServer
from eidos_runtime.sandbox.windows_mxc import MxcSelfTestResult


RUNTIME_ROOT = Path(__file__).resolve().parents[1]


def test_response_server_import_defers_heavy_optional_sdks() -> None:
    forbidden = (
        "anthropic",
        "openai",
        "pydantic_ai",
        "aibot",
        "dingtalk_stream",
        "lark_oapi",
        "mcp",
        "asyncssh",
    )
    script = (
        "import json, sys; "
        "import eidos_runtime.protocol.response_server; "
        f"loaded = [name for name in {forbidden!r} if name in sys.modules]; "
        "print(json.dumps(loaded))"
    )
    env = {**os.environ, "PYTHONPATH": str(RUNTIME_ROOT)}
    completed = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=True,
    )
    loaded = json.loads(completed.stdout.strip())
    assert loaded == [], f"Heavy optional SDKs must stay lazy at startup: {loaded}"


@pytest.mark.parametrize(
    "path",
    [
        "app/con_helper.py",
        "app/common/utils.py",
        "app/aux_utils/file.py",
        "app/lpt_info.py",
        "app/nullable.py",
    ],
)
def test_validate_windows_resource_path_accepts_non_reserved_prefixes(path: str) -> None:
    assert validate_windows_resource_path(path) == path


@pytest.mark.parametrize(
    "path",
    [
        "app/CON",
        "app/con.txt",
        "app/NUL.py",
        "app/PRN",
        "app/AUX.json",
        "app/COM1",
        "app/com9.dat",
        "app/LPT\u00b9.txt",
        "app/CONOUT$",
        "app/trailing.",
        "app/trailing ",
        "app/file.py:stream",
        "app/bad\x01name",
    ],
)
def test_validate_windows_resource_path_rejects_unsafe_and_reserved_names(path: str) -> None:
    with pytest.raises(ValueError, match="unsafe Windows name"):
        validate_windows_resource_path(path)


@pytest.mark.skipif(sys.platform != "win32", reason="requires Windows NTFS handle checks")
def test_windows_pinned_directory_and_read_verified_file_fail_closed(tmp_path: Path) -> None:
    from eidos_runtime.infrastructure import windows_files

    windows_files.configure_process_file_owner()
    root = (tmp_path / "tree").resolve()
    nested = root / "sub" / "deep"
    nested.mkdir(parents=True)
    ok_file = nested / "ok.txt"
    ok_file.write_bytes(b"hello-eidos")
    big_file = nested / "big.txt"
    big_file.write_bytes(b"x" * 64)

    import _winapi

    outside = (tmp_path / "outside").resolve()
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret")
    _winapi.CreateJunction(str(outside), str(root / "link"))

    with windows_files.pinned_directory(root):
        assert windows_files.read_verified_file(ok_file, max_bytes=32, owned=True) == b"hello-eidos"
        with pytest.raises(PermissionError, match="reparse"):
            windows_files.read_verified_file(root / "link" / "secret.txt", max_bytes=32, owned=True)
        with pytest.raises(PermissionError, match="size limit"):
            windows_files.read_verified_file(big_file, max_bytes=32, owned=True)
        with pytest.raises(PermissionError):
            windows_files.read_verified_file(nested, max_bytes=32, owned=True)
        assert windows_files.owner_matches(nested, private=False)


@pytest.mark.skipif(sys.platform != "win32", reason="requires Windows NTFS junction checks")
def test_windows_declared_inventory_rejects_junction_escape(tmp_path: Path) -> None:
    import _winapi
    from eidos_runtime.infrastructure import windows_files

    windows_files.configure_process_file_owner()
    bundle = (tmp_path / "bundle").resolve()
    bundle.mkdir()
    outside = (tmp_path / "outside").resolve()
    outside.mkdir()
    secret = outside / "secret.py"
    secret.write_bytes(b"secret")
    _winapi.CreateJunction(str(outside), str(bundle / "linked"))

    manifest_path = bundle / "runtime.json"
    manifest_path.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "bundleId": "eidos-test",
                "bundleVersion": "1.0.0",
                "target": "win32-x64",
                "files": [
                    {
                        "path": "linked/secret.py",
                        "sha256": hashlib.sha256(b"secret").hexdigest(),
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeDependencyCatalogError, match="escapes bundle root"):
        RuntimeDependencyCatalog.from_manifest(manifest_path)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows concurrent MXC self-test path")
def test_windows_initialize_joins_concurrent_mxc_self_test_on_startup_failure() -> None:
    from eidos_runtime.infrastructure import windows_files

    windows_files.configure_process_file_owner()
    started = threading.Event()
    finished = threading.Event()

    def slow_mxc_self_test(_catalog: object) -> MxcSelfTestResult:
        started.set()
        time.sleep(0.15)
        finished.set()
        return MxcSelfTestResult(available=True)

    with tempfile.TemporaryDirectory(prefix="eidos-startup-fail-") as data_directory:
        output = io.StringIO()
        server = RuntimeServer(output, Path(data_directory), ScriptedModel([]))
        try:
            with (
                patch(
                    "eidos_runtime.protocol.server.discover_runtime_dependency_catalog",
                    return_value=object(),
                ),
                patch(
                    "eidos_runtime.protocol.server.run_mxc_self_test",
                    side_effect=slow_mxc_self_test,
                ),
                patch(
                    "eidos_runtime.protocol.server.deploy_system_skills",
                    side_effect=SkillReadError("fixture_boom"),
                ),
            ):
                server.handle({
                    "jsonrpc": "2.0",
                    "id": "client-init",
                    "method": "initialize",
                    "params": {
                        "client": {"name": "test", "version": "1.0.0"},
                        "protocolVersion": 1,
                    },
                })
            # The concurrent self-test worker must already be joined before initialize returns.
            assert started.is_set()
            assert finished.is_set()
            assert server.initialized is False
            message = json.loads(output.getvalue().splitlines()[-1])
            assert message["error"]["data"]["code"] == "INTERNAL_ERROR"
        finally:
            server.close()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows concurrent MXC self-test path")
def test_windows_initialize_fails_closed_when_concurrent_mxc_self_test_fails() -> None:
    from eidos_runtime.infrastructure import windows_files

    windows_files.configure_process_file_owner()
    with tempfile.TemporaryDirectory(prefix="eidos-startup-mxc-fail-") as data_directory:
        output = io.StringIO()
        server = RuntimeServer(output, Path(data_directory), ScriptedModel([]))
        try:
            with (
                patch(
                    "eidos_runtime.protocol.server.discover_runtime_dependency_catalog",
                    return_value=object(),
                ),
                patch(
                    "eidos_runtime.protocol.server.run_mxc_self_test",
                    return_value=MxcSelfTestResult(available=False, failures=("mxc_probe_failed",)),
                ),
            ):
                server.handle({
                    "jsonrpc": "2.0",
                    "id": "client-init",
                    "method": "initialize",
                    "params": {
                        "client": {"name": "test", "version": "1.0.0"},
                        "protocolVersion": 1,
                    },
                })
            assert server.initialized is True
            assert server.shell_available is False
            message = json.loads(output.getvalue().splitlines()[-1])
            assert message["result"]["capabilities"]["runShell"] is False
        finally:
            server.close()


def test_windows_fast_inventory_path_allowed_matches_fail_closed_boundaries() -> None:
    from pathlib import PureWindowsPath

    from eidos_runtime.runtime.runtime_dependencies import (
        _windows_fast_inventory_path_allowed,
        _windows_root_prefix,
    )

    roots = (_windows_root_prefix(PureWindowsPath(r"C:\Eidos\Bundle")),)  # type: ignore[arg-type]
    forbidden = (_windows_root_prefix(PureWindowsPath(r"C:\Eidos\Bundle\Data")),)  # type: ignore[arg-type]

    assert _windows_fast_inventory_path_allowed(r"C:\Eidos\Bundle\python\lib.py", roots, forbidden)
    assert _windows_fast_inventory_path_allowed(r"c:\eidos\bundle\sub\file.dll", roots, forbidden)
    assert _windows_fast_inventory_path_allowed(r"C:\Eidos\Bundle\Data_ok\file.py", roots, forbidden)

    for rejected in (
        "",
        r"relative\file.py",
        r"C:\Eidos\Bundle_evil\file.py",
        r"C:\Eidos\Bundle\Data",
        r"C:\Eidos\Bundle\Data\secret.db",
        r"C:\Eidos\Bundle\.\Data\secret.db",
        r"C:\Eidos\Bundle\..\outside.py",
        r"C:/Eidos/Bundle/python/lib.py",
        r"C:\Eidos\Bundle\a\\b.py",
        r"C:\Eidos\Bundle\sub\.",
        r"C:\Eidos\Bundle\sub\\",
        "C:\\Eidos\\Bundle\\bad\x00.py",
    ):
        assert not _windows_fast_inventory_path_allowed(rejected, roots, forbidden), rejected


def test_run_resources_module_lazy_mcp_manager_attribute_supports_patching() -> None:
    import eidos_runtime.runtime.run_resources as run_resources

    with patch("eidos_runtime.runtime.run_resources.McpManager.start", return_value=()) as mocked:
        assert run_resources.McpManager.start is mocked

