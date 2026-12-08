from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import stat
import subprocess
import threading
import time

import pytest

from eidos_runtime.infrastructure import host_processes, local_files
from eidos_runtime.tools.workspace import (
    TOOL_DEADLINE_SECONDS,
    TOOL_SPECS,
    ToolExecutor,
)
from eidos_runtime.workspace.discovery_scope import WorkspaceDiscoveryScope
from eidos_runtime.workspace.search_driver import (
    RipgrepFileEnumerator,
    RipgrepSearchDriver,
    WorkspaceSearchRequest,
)


def test_list_files_timeout_budget_is_15_seconds() -> None:
    spec = next(item for item in TOOL_SPECS if item.name == "list_files")
    assert spec.timeout_seconds == 15
    assert TOOL_DEADLINE_SECONDS == 15.0


def test_directory_stat_walker_reuses_ancestors_rejects_bad_paths_and_cleans_up(
    tmp_path: Path,
) -> None:
    root = (tmp_path / "repo").resolve()
    (root / "a" / "b").mkdir(parents=True)
    (root / "a" / "c").mkdir(parents=True)
    file_one = root / "a" / "b" / "one.py"
    file_two = root / "a" / "b" / "two.py"
    file_three = root / "a" / "c" / "three.py"
    file_one.write_bytes(b"1\n")
    file_two.write_bytes(b"2\n")
    file_three.write_bytes(b"3\n")

    root_fd = local_files.open_directory(root)
    try:
        with local_files.directory_stat_walker(root_fd) as walker:
            assert stat.S_ISREG(walker.lstat(("a", "b", "one.py")).st_mode)
            assert stat.S_ISREG(walker.lstat(("a", "b", "two.py")).st_mode)
            with pytest.raises(OSError):
                walker.lstat(("missing", "ghost.py"))
            with pytest.raises(OSError):
                walker.lstat(("..", "outside.py"))
            if local_files.WINDOWS:
                with pytest.raises(OSError):
                    walker.lstat(("a", "CON"))
            # Subsequent valid sibling lookup still works after rejected paths.
            assert stat.S_ISREG(walker.lstat(("a", "c", "three.py")).st_mode)

        if local_files.WINDOWS:
            from eidos_runtime.infrastructure import windows_files

            assert windows_files._active_pinned_directories() == []

        # Concurrent walkers on the same root do not conflict on share mode.
        def walk_all() -> list[int]:
            with local_files.directory_stat_walker(root_fd) as walker:
                return [
                    walker.lstat(("a", "b", "one.py")).st_size,
                    walker.lstat(("a", "b", "two.py")).st_size,
                    walker.lstat(("a", "c", "three.py")).st_size,
                ]

        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(lambda _: walk_all(), range(3)))
        assert results == [[2, 2, 2]] * 3
    finally:
        os.close(root_fd)


def test_directory_stat_walker_rejects_symlink_or_junction_directory(
    tmp_path: Path,
) -> None:
    root = (tmp_path / "repo").resolve()
    outside = (tmp_path / "outside").resolve()
    root.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("secret\n", encoding="utf-8")
    (root / "normal").mkdir()
    (root / "normal" / "ok.txt").write_text("ok\n", encoding="utf-8")
    link_dir = root / "linked"
    if local_files.WINDOWS:
        completed = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link_dir), str(outside)],
            capture_output=True,
            check=False,
        )
        if completed.returncode != 0:
            pytest.skip("NTFS junction creation is unavailable")
    else:
        link_dir.symlink_to(outside, target_is_directory=True)

    root_fd = local_files.open_directory(root)
    try:
        with local_files.directory_stat_walker(root_fd) as walker:
            with pytest.raises(OSError):
                walker.lstat(("linked", "secret.txt"))
            # Cached rejected directory stays rejected on repeated access.
            with pytest.raises(OSError):
                walker.lstat(("linked", "other.txt"))
            assert stat.S_ISREG(walker.lstat(("normal", "ok.txt")).st_mode)
    finally:
        os.close(root_fd)

    with ToolExecutor(root) as executor:
        listed = executor.execute("list_files", {}, threading.Event())
    assert listed["outcome"] == "success"
    assert listed["data"]["paths"] == ["normal/", "normal/ok.txt"]


def test_list_files_prunes_redundant_deep_stats_and_keeps_regular_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = (tmp_path / "repo").resolve()
    deep = root / "pkg" / "sub" / "nested"
    deep.mkdir(parents=True)
    for index in range(15):
        (deep / f"file_{index:02d}.py").write_text("x = 1\n", encoding="utf-8")
    (root / "root.py").write_text("ok = True\n", encoding="utf-8")

    lstat_calls: list[tuple[str, ...]] = []
    original_factory = local_files.directory_stat_walker

    class _CountingWalker:
        def __init__(self, root_fd: int) -> None:
            self._inner = original_factory(root_fd)

        def __enter__(self) -> _CountingWalker:
            self._inner.__enter__()
            return self

        def __exit__(self, *args: object) -> None:
            self._inner.__exit__(*args)

        def lstat(self, parts: tuple[str, ...]) -> os.stat_result:
            lstat_calls.append(parts)
            return self._inner.lstat(parts)

    monkeypatch.setattr(local_files, "directory_stat_walker", _CountingWalker)

    with ToolExecutor(root) as executor:
        listed = executor.execute("list_files", {"maxDepth": 1}, threading.Event())

    assert listed["outcome"] == "success"
    assert listed["data"]["paths"] == ["pkg/", "root.py"]
    # Only one deep file under pkg/ needs stat to confirm pkg/ contains a regular file,
    # plus root.py itself.
    assert len(lstat_calls) == 2


def test_nested_gitignore_is_directory_scoped_and_ignores_parent_outside_workspace(
    tmp_path: Path,
) -> None:
    (tmp_path / ".gitignore").write_text("outer_rule.txt\n", encoding="utf-8")
    root = (tmp_path / "repo").resolve()
    (root / "services" / "app").mkdir(parents=True)
    (root / "services" / "other").mkdir(parents=True)
    (root / "target").mkdir(parents=True)
    (root / ".gitignore").write_text("target/\n", encoding="utf-8")
    (root / "services" / "app" / ".gitignore").write_text("*.gen.py\n", encoding="utf-8")
    (root / "services" / "app" / "skip.gen.py").write_text("skip\n", encoding="utf-8")
    (root / "services" / "app" / "keep.py").write_text("keep\n", encoding="utf-8")
    (root / "services" / "other" / "skip.gen.py").write_text("sibling\n", encoding="utf-8")
    (root / "services" / "other" / "outer_rule.txt").write_text("outside\n", encoding="utf-8")
    (root / "target" / "ignored.txt").write_text("ignored\n", encoding="utf-8")

    enumerator = RipgrepFileEnumerator()
    paths, truncated = enumerator.enumerate(
        root, deadline=time.monotonic() + 10.0, max_entries=100, cancel=threading.Event()
    )
    assert not truncated
    assert "services/app/skip.gen.py" not in paths
    assert "services/app/keep.py" in paths
    assert "services/other/skip.gen.py" in paths
    assert "services/other/outer_rule.txt" in paths
    assert "target/ignored.txt" not in paths

    # .eidosignore negation fallback still reincludes paths ignored by root .gitignore.
    (root / ".eidosignore").write_text("!target/keep.txt\n", encoding="utf-8")
    (root / "target" / "keep.txt").write_text("keep\n", encoding="utf-8")
    fallback_paths, truncated = enumerator.enumerate(
        root, deadline=time.monotonic() + 10.0, max_entries=100, cancel=threading.Event()
    )
    assert not truncated
    assert "target/keep.txt" in fallback_paths


def test_list_files_parallel_nested_repository_respects_nested_gitignore(
    tmp_path: Path,
) -> None:
    root = (tmp_path / "repo").resolve()
    root.mkdir()
    (root / ".gitignore").write_text("target/\n", encoding="utf-8")
    (root / "node_modules" / "pkg").mkdir(parents=True)
    (root / "node_modules" / "pkg" / ".gitignore").write_text("*\n", encoding="utf-8")
    (root / "node_modules" / "pkg" / "index.js").write_text("module.exports = 1;\n", encoding="utf-8")
    (root / "target" / "classes").mkdir(parents=True)
    (root / "target" / "classes" / "Main.class").write_bytes(b"class")

    (root / "service" / ".gitignore").parent.mkdir(parents=True)
    (root / "service" / ".gitignore").write_text("*.generated.py\n", encoding="utf-8")
    for pkg in range(12):
        directory = root / "service" / f"mod_{pkg:02d}" / "sub"
        directory.mkdir(parents=True)
        for idx in range(15):
            (directory / f"file_{idx:02d}.py").write_text("x = 1\n", encoding="utf-8")
        (directory / "skip.generated.py").write_text("x = 0\n", encoding="utf-8")

    with ToolExecutor(root) as executor:
        cancel = threading.Event()
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(
                pool.map(lambda _: executor.execute("list_files", {}, cancel), range(3))
            )

    expected_paths = results[0]["data"]["paths"]
    for result in results:
        assert result["outcome"] == "success"
        assert result["data"]["paths"] == expected_paths
        assert "service/mod_00/sub/file_00.py" in result["data"]["paths"]
        assert all(not p.endswith(".generated.py") for p in result["data"]["paths"])
        assert all(not p.startswith("node_modules") for p in result["data"]["paths"])
        assert all(not p.startswith("target") for p in result["data"]["paths"])


@pytest.mark.skipif(not local_files.WINDOWS, reason="Windows file sharing semantics")
def test_list_files_allows_concurrent_windows_file_replacements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from eidos_runtime.infrastructure import windows_files

    root = (tmp_path / "repo").resolve()
    nested = root / "nested"
    nested.mkdir(parents=True)
    (nested / "a-listed.txt").write_bytes(b"listed\n")
    (nested / "z-source.txt").write_bytes(b"new workspace file\n")
    (nested / "z-target.txt").write_bytes(b"old workspace file\n")
    outside_source = root.parent / "source.txt"
    outside_target = root.parent / "target.txt"
    outside_source.write_bytes(b"new sibling file\n")
    outside_target.write_bytes(b"old sibling file\n")

    walking = threading.Event()
    resume = threading.Event()
    lstat = windows_files.DirectoryStatWalker.lstat

    def pause_after_stat(walker: windows_files.DirectoryStatWalker, parts: tuple[str, ...]):
        result = lstat(walker, parts)
        if parts == ("nested", "a-listed.txt"):
            walking.set()
            assert resume.wait(10)
        return result

    monkeypatch.setattr(windows_files.DirectoryStatWalker, "lstat", pause_after_stat)
    with ToolExecutor(root) as executor, ThreadPoolExecutor(max_workers=1) as pool:
        listing = pool.submit(executor.execute, "list_files", {}, threading.Event())
        try:
            assert walking.wait(10)
            assert not listing.done()
            windows_files.replace(nested / "z-source.txt", nested / "z-target.txt")
            os.replace(outside_source, outside_target)
        finally:
            resume.set()
        result = listing.result(timeout=10)

    assert result["outcome"] == "success"
    assert "nested/a-listed.txt" in result["data"]["paths"]
    assert (nested / "z-target.txt").read_bytes() == b"new workspace file\n"
    assert outside_target.read_bytes() == b"new sibling file\n"


def test_many_nested_gitignores_keep_constant_argv_and_directory_scope(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = (tmp_path / "repo").resolve()
    for index in range(450):
        directory = root / "modules" / f"workspace_module_{index:03d}_规则"
        directory.mkdir(parents=True)
        (directory / ".gitignore").write_bytes(b"skip.txt\n" if index == 449 else b"# fixture\n")
    last_module = root / "modules" / "workspace_module_449_规则"
    (last_module / "skip.txt").write_bytes(b"fixture needle\n")
    (last_module / "visible.txt").write_bytes(b"fixture needle\n")
    src = root / "src"
    src.mkdir()
    (src / "skip.txt").write_bytes(b"fixture needle\n")
    (src / "visible.txt").write_bytes(b"fixture needle\n")

    ambient_config = tmp_path / "ambient.conf"
    ambient_config.write_bytes(b"--glob\n!**/visible.txt\n")
    monkeypatch.setenv("RIPGREP_CONFIG_PATH", str(ambient_config))
    start = host_processes.start
    observed_argvs: list[list[str]] = []

    def record_start(argv, **kwargs):
        assert "RIPGREP_CONFIG_PATH" not in kwargs["env"]
        assert "--no-config" in argv
        assert "--no-require-git" in argv
        assert "--ignore-file" not in argv
        assert len(subprocess.list2cmdline(argv)) < 4_096
        observed_argvs.append(list(argv))
        return start(argv, **kwargs)

    monkeypatch.setattr(host_processes, "start", record_start)
    cancel = threading.Event()
    with ToolExecutor(root) as executor:
        limited = executor.execute("list_files", {"maxEntries": 3}, cancel)
        listed_last = executor.execute(
            "list_files", {"path": "modules/workspace_module_449_规则"}, cancel
        )
        listed_src = executor.execute("list_files", {"path": "src"}, cancel)
    descriptor = local_files.open_directory(root)
    try:
        scope = WorkspaceDiscoveryScope.load(descriptor)
    finally:
        os.close(descriptor)
    searched = RipgrepSearchDriver().search(
        WorkspaceSearchRequest(
            query="fixture needle", workspace_path=root, deadline=time.monotonic() + 10,
            max_results=10, max_preview_characters=100, discovery_scope=scope,
        ),
        cancel,
    )

    assert limited["outcome"] == "success"
    assert len(limited["data"]["paths"]) == 3
    assert limited["data"]["truncated"] is True
    assert listed_last["outcome"] == "success"
    assert listed_last["data"]["paths"] == [
        "modules/workspace_module_449_规则/.gitignore",
        "modules/workspace_module_449_规则/visible.txt",
    ]
    assert listed_src["outcome"] == "success"
    assert listed_src["data"]["paths"] == ["src/skip.txt", "src/visible.txt"]
    assert [match.path for match in searched.matches] == [
        "modules/workspace_module_449_规则/visible.txt",
        "src/skip.txt",
        "src/visible.txt",
    ]
    # One rg process per call (no separate ignore-file pre-scan process).
    assert len(observed_argvs) == 4
