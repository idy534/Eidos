"""Objective grader: probes, regressions, hidden original tests (informational), lint."""
import json, subprocess, sys, tempfile, xml.etree.ElementTree as ET
from pathlib import Path

REPO = Path("/Users/xielei/Documents/Agent Frame/Eidos")
SP = Path("/private/tmp/claude-501/s/279665960025/scratchpad")
PY = str(REPO / ".venv/bin/python")
REGRESSION = {
    "t1": ["test_checkpoints.py", "test_session_conversation_fork.py", "test_session_fork_application.py",
           "test_session_managed_worktree.py", "test_typed_session_repository.py", "test_persistence_layout.py",
           "test_project_lifecycle.py", "test_architecture_rules.py"],
    "t2": ["test_custom_tool_contract.py", "test_model_retry_recovery.py", "test_architecture_rules.py"],
}
HIDDEN = {
    "t1": ("runtime/tests/test_checkpoints.py", ["test_session_with_checkpoint_deletes_and_releases_its_snapshot",
                                                "test_session_delete_detaches_snapshot_when_release_did_not_run"]),
    "t2": (None, None),  # hidden public-API tests are already part of the t2 probe file
}

def sh(cmd, cwd, env=None):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)

def junit(path):
    if not path.exists():
        return {"passed": 0, "failed": 0, "errors": 1, "total": 1, "failures": ["no junit"]}
    root = ET.parse(path).getroot()
    cases = root.iter("testcase")
    res = {"passed": 0, "failed": 0, "total": 0, "failures": []}
    for c in cases:
        res["total"] += 1
        if c.find("failure") is not None or c.find("error") is not None:
            res["failed"] += 1; res["failures"].append(c.get("classname", "") + "::" + c.get("name"))
        elif c.find("skipped") is None:
            res["passed"] += 1
    return res

def pytest(wt, targets, xml, timeout=600):
    """Run each target file separately; a file that hangs past `timeout` counts as one failure."""
    import os
    env = dict(os.environ, EIDOS_PROJECTLESS_ROOT=str(wt / ".plr"))
    total = {"passed": 0, "failed": 0, "total": 0, "failures": []}
    logs = ""
    for n, target in enumerate(targets):
        part = Path(f"{xml}.{n}.xml")
        try:
            r = subprocess.run([PY, "-m", "pytest", "-p", "no:cacheprovider", "-q", target,
                                f"--junitxml={part}"], cwd=wt, env=env, capture_output=True,
                               text=True, timeout=timeout)
            res, logs = junit(part), logs + r.stdout[-1500:]
        except subprocess.TimeoutExpired:
            res = {"passed": 0, "failed": 1, "total": 1, "failures": [f"{target}::HUNG>{timeout}s"]}
        for k in ("passed", "failed", "total"):
            total[k] += res[k]
        total["failures"] += res["failures"]
    return total, logs

def main(commit, base, task, out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    wt = Path(tempfile.mkdtemp(dir=SP / "eval/grade"))
    sh(["git", "worktree", "add", "-q", "--detach", str(wt), commit], REPO)
    try:
        changed = sh(["git", "diff", "--name-only", base, commit], REPO).stdout.split()
        numstat = sh(["git", "diff", "--numstat", base, commit], REPO).stdout
        added = sum(int(l.split()[0]) for l in numstat.splitlines() if l.split()[0].isdigit())
        removed = sum(int(l.split()[1]) for l in numstat.splitlines() if l.split()[1].isdigit())
        result = {"commit": commit, "task": task, "changed_files": changed, "added": added, "removed": removed}
        reg_targets = [f"runtime/tests/{f}" for f in REGRESSION[task]]
        result["regression"], log1 = pytest(wt, reg_targets, out / "regression.xml")
        (wt / f"runtime/tests/test_zz_probe_{task}.py").write_text((SP / f"eval/probes/test_zz_probe_{task}.py").read_text())
        result["probe"], log2 = pytest(wt, [f"runtime/tests/test_zz_probe_{task}.py"], out / "probe.xml")
        hidden_file, hidden_tests = HIDDEN[task]
        if hidden_file:
            original = sh(["git", "show", f"eval/x:{hidden_file}"], REPO).stdout
            (wt / hidden_file).write_text(original)
            result["hidden_original"], log3 = pytest(wt, [f"{hidden_file}::{t}" for t in hidden_tests], out / "hidden.xml")
        py_changed = [f for f in changed if f.endswith(".py") and (wt / f).exists()]
        lint = sh([str(REPO / ".venv/bin/ruff"), "check", *py_changed], wt) if py_changed else None
        result["ruff_ok"] = lint is None or lint.returncode == 0
        result["ruff_out"] = "" if lint is None else lint.stdout[-1500:]
        (out / "grade.json").write_text(json.dumps(result, indent=2))
        (out / "logs.txt").write_text(log1 + "\n=====\n" + log2)
        print(json.dumps({k: result[k] for k in ("probe", "regression", "ruff_ok", "added", "removed")}, default=str)[:600])
    finally:
        sh(["git", "worktree", "remove", "--force", str(wt)], REPO)

if __name__ == "__main__":
    main(*sys.argv[1:])
