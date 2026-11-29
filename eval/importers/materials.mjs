import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { archive, extract, fixturePaths, preparationEnvironment, readTask, workingCopy } from "../lib/fixtures.mjs";
import { checked, evalRoot, git, readJson, repo, writeJson } from "../lib/system.mjs";

const astWarning = "ignore:ast.:DeprecationWarning";
const readRow = `
import json, sys
import pyarrow.parquet as pq
table = pq.read_table(sys.argv[1], filters=[("instance_id", "=", sys.argv[2])])
if table.num_rows != 1:
    raise SystemExit("Expected exactly one SWE-bench Verified row")
print(json.dumps(table.to_pylist()[0]))
`;

// Installed into the private task material alongside the exact test selectors.
const pytestDriver = `
import json, sys
from pathlib import Path
import xml.etree.ElementTree as ET

if sys.argv[1] == "results":
    root = ET.parse(sys.argv[2]).getroot()
    tests = list(root.iter("testcase"))
    failures = [case.attrib["name"] for case in tests if case.find("failure") is not None]
    errors = [case.attrib["name"] for case in tests if case.find("error") is not None]
    skipped = [case.attrib["name"] for case in tests if case.find("skipped") is not None]
    print(json.dumps({"tests": len(tests), "failures": failures, "errors": errors, "skipped": skipped}))
else:
    import pytest
    config = json.loads(Path(__file__).with_name("grader.json").read_text())
    group = config["groups"][sys.argv[1]]
    raise SystemExit(pytest.main(["-q", "-p", "no:cacheprovider",
                                 "-W", config["pythonWarnings"], "--junitxml=" + sys.argv[2], *group]))
`;

async function prepareEidosMaterials(fixture, env) {
  const { config } = await readTask("eidos-revoked-snapshots");
  const base = config.fixture.baseCommit;
  const material = await readJson(path.join(fixture.material, "grader.json"));
  if (!/^[a-f0-9]{40}$/.test(material.fixCommit) || material.baseCommit !== base || material.graderId !== config.graderId) {
    throw new Error("Eidos 私有判分材料与任务卡不一致");
  }
  const actualParent = (await checked(git, ["rev-parse", material.fixCommit + "^"], { cwd: repo, env })).toString().trim();
  if (actualParent !== base) throw new Error("Eidos 修复提交的父版本与任务卡不一致");
  await archive(repo, base, fixture.archive, env);
  return config;
}

function selectors(value) {
  const items = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(items) || !items.length || !items.every(item => typeof item === "string" && /^(?:testing|tests)\//.test(item) && !item.includes("\0"))) {
    throw new Error("SWE-bench 测试选择器格式不受支持");
  }
  return items;
}

async function prepareSweMaterials(roots, fixture, env, instance) {
  const publicDir = path.join(evalRoot, "tasks", "swe-pytest");
  const source = await readJson(path.join(publicDir, "source.json"));
  if (instance) source.instanceId = instance;
  if (!/^pytest-dev__pytest-[1-9]\d+$/.test(source.instanceId) || source.dataset !== "princeton-nlp/SWE-bench_Verified") {
    throw new Error("候选题必须属于 SWE-bench Verified 的 pytest 仓库");
  }
  const hf = `https://huggingface.co/datasets/${source.dataset}`;
  const timeoutMs = 180_000;
  const dataset = source.revision;
  if (!/^[a-f0-9]{40}$/.test(dataset)) throw new Error("无法固定 SWE-bench 数据集版本");
  const staging = await mkdtemp(path.join(fixture.material, "import-"));
  try {
    const parquet = path.join(staging, "test.parquet");
    await checked("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location", "--max-filesize", "50000000", "--output", parquet,
      `${hf}/resolve/${dataset}/data/test-00000-of-00001.parquet`], { env, timeoutMs });
    const row = JSON.parse(await checked("uv", ["run", "--isolated", "--no-project", "--python", source.python, "--with", "pyarrow==19.0.1",
      "python", "-I", "-c", readRow, parquet, source.instanceId], { env, cwd: staging, timeoutMs: 600_000 }));
    if (row.repo !== "pytest-dev/pytest" || !/^[a-f0-9]{40}$/.test(row.base_commit) || !row.problem_statement?.trim() || !row.patch || !row.test_patch) {
      throw new Error("SWE-bench 行缺少所需的材料");
    }
    if (!/^\d+\.\d+(\.\d+)?$/.test(row.version)) throw new Error("pytest 版本格式不受支持");
    const archiveBuildVersion = row.version.split(".").length === 2 ? `${row.version}.0` : row.version;

    const upstream = path.join(staging, "upstream");
    const remote = `https://github.com/${row.repo}.git`;
    await checked(git, ["init", "--bare", "--quiet", upstream], { env });
    await checked(git, ["-C", upstream, "fetch", "--depth=1", "--no-tags", remote, row.base_commit], { env, timeoutMs });
    await archive(upstream, row.base_commit, fixture.archive, env);
    const config = {
      schemaVersion: 1, taskId: "swe-pytest", taskVersion: `2@${dataset}`, kind: "code_change", source: "swe_bench_verified", comparability: "macos_adapted",
      split: "development", promptFile: "prompt.md", fixture: { kind: "git_archive", repository: remote, baseCommit: row.base_commit, python: source.python },
      environment: "macos_native", networkPolicy: "none", memoryMode: "off", expectedRunStatus: ["succeeded"], interactionPolicy: "fixed_inputs_only",
      budget: { agentSeconds: 600, maxModelCalls: 100, diskMiB: 3072 }, graderId: "swe-pytest-macos-v1", canary: "eidos-eval-stage-zero-swe-pytest-01",
    };
    const grader = {
      schemaVersion: 1, graderId: config.graderId, allowedSources: ["src/_pytest", "src/pytest"], pythonPath: "src", testPatch: true,
      previousTaskVersions: { [`1@${dataset}`]: config.graderId },
      pythonWarnings: astWarning,
      timeoutSeconds: 300, groups: { FAIL_TO_PASS: selectors(row.FAIL_TO_PASS), PASS_TO_PASS: selectors(row.PASS_TO_PASS) },
      expectsAlternative: false, datasetRevision: dataset, instanceId: source.instanceId, baseCommit: row.base_commit, canary: config.canary,
    };
    await Promise.all([
      writeFile(path.join(fixture.material, "reference.patch"), row.patch, { mode: 0o600 }),
      writeFile(path.join(fixture.material, "hidden-tests.patch"), row.test_patch, { mode: 0o600 }),
      writeFile(path.join(fixture.material, "grader.py"), pytestDriver, { mode: 0o600 }),
      writeJson(path.join(fixture.material, "grader.json"), grader),
      writeFile(path.join(publicDir, "prompt.md"), `${row.problem_statement.replaceAll("\r\n", "\n").trim()}\n\nLocal fixture: dependencies are already installed. To test this checkout locally, run \`PYTHONPATH=src PYTHONWARNINGS=${astWarning} python -m pytest -W ${astWarning}\` with your test selectors.\n`),
      writeJson(path.join(publicDir, "task.json"), config),
      writeJson(path.join(publicDir, "provenance.json"), { ...source, baseCommit: row.base_commit, archiveBuildVersion, upstreamLicense: "MIT" }),
    ]);
    // A documentation-only change is a deliberately incomplete attempt. A
    // curator can substitute a closer partial fix and add an alternative.
    await workingCopy(roots, { ...fixture, generatedVersion: null }, async copy => {
      const names = (await readdir(path.join(copy.workspace, "src", "_pytest"))).filter(name => name === "__init__.py");
      if (names.length !== 1) throw new Error("SWE-bench pytest 源码布局不受支持");
      const target = path.join(copy.workspace, "src", "_pytest", names[0]);
      await writeFile(target, Buffer.concat([await readFile(target), Buffer.from("\n# The issue still needs a behavior change.\n")]));
      await writeFile(path.join(fixture.material, "incomplete.patch"), await checked(git, ["diff", "--"], { cwd: copy.workspace, env: copy.env }), { mode: 0o600 });
    });
    return config;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepare(roots, taskIds, { online, instance } = {}) {
  if (instance && (!online || !taskIds.includes("swe-pytest"))) throw new Error("更换候选题需要 prepare --online --task swe-pytest");
  const environment = await preparationEnvironment(roots);
  const proxyNames = ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  const onlineProxy = Object.fromEntries(proxyNames.filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const env = { ...environment, ...(online ? onlineProxy : { UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never" }) };
  const stages = path.join(roots.runs, "fixtures");
  await mkdir(stages, { recursive: true, mode: 0o700 });
  {
    const venv = path.join(stages, "runtime-venv");
    const command = ["sync", "--locked", "--no-dev", "--python", "3.12.13"];
    await checked("uv", command, { cwd: repo, env: { ...env, UV_PROJECT_ENVIRONMENT: venv }, timeoutMs: 900_000 });
    const python = path.join(venv, "bin", "python");
    const [pythonVersion, uvVersion, gitVersion, architecture] = await Promise.all([
      checked(python, ["--version"], { env }), checked("uv", ["--version"], { env }), checked(git, ["--version"], { env }),
      checked("/usr/sbin/sysctl", ["-n", "hw.memsize", "machdep.cpu.brand_string"], { env }),
    ]);
    await writeJson(path.join(stages, "runtime.json"), { python, pythonVersion: pythonVersion.toString().trim(), uvVersion: uvVersion.toString().trim(),
      gitVersion: gitVersion.toString().trim(), machine: architecture.toString().trim().split("\n"), locale: env.LANG, timeZone: env.TZ });
  }
  for (const taskId of taskIds) {
    const fixture = fixturePaths(roots, taskId);
    await Promise.all([fixture.root, fixture.material].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
    await rm(fixture.calibration, { force: true });
    await rm(fixture.ready, { force: true });
    let config;
    if (taskId === "eidos-revoked-snapshots") config = await prepareEidosMaterials(fixture, env);
    else if (online) config = await prepareSweMaterials(roots, fixture, env, instance);
    else throw new Error("SWE-bench 首次准备需要下载数据与源码，请在获准网络的终端运行 prepare --online");
    await installTask(config, fixture, env);
    console.log(`已准备 ${taskId}`);
  }
}

async function installTask(config, fixture, env) {
  const venvEnv = { ...env, UV_PROJECT_ENVIRONMENT: fixture.venv };
  const timeoutMs = 900_000;
  const python = path.join(fixture.venv, "bin", "python");
  const root = await mkdtemp(path.join(fixture.root, "setup-"));
  try {
    const workspace = path.join(root, "workspace");
    await extract(fixture.archive, workspace, env);
    if (config.source === "eidos_history") {
      await checked("uv", ["sync", "--locked", "--python", config.fixture.python], { cwd: workspace, env: venvEnv, timeoutMs });
    } else {
      await checked("uv", ["venv", "--clear", "--python", config.fixture.python, fixture.venv], { cwd: workspace, env: venvEnv, timeoutMs });
      await checked("uv", ["pip", "install", "--python", python, "attrs==23.2.0", "iniconfig==2.0.0", "packaging==23.2", "pluggy==1.5.0", "py==1.11.0",
        "exceptiongroup==1.2.2", "tomli==2.0.1", "hypothesis==6.112.0", "setuptools==69.5.1", "setuptools-scm==8.1.0", "wheel==0.43.0",
        "requests==2.32.3", "pexpect==4.9.0", "argcomplete==3.5.1", "xmlschema==3.4.1"], { cwd: workspace, env: venvEnv, timeoutMs });
      const { archiveBuildVersion } = await readJson(path.join(evalRoot, "tasks", config.taskId, "provenance.json"));
      await checked("uv", ["pip", "install", "--python", python, "--no-build-isolation", "--no-deps", "."],
        { cwd: workspace, env: { ...venvEnv, SETUPTOOLS_SCM_PRETEND_VERSION: archiveBuildVersion }, timeoutMs });
      // setuptools-scm generates this module in the wheel but it is absent from git archive.
      const versionModule = await checked(python, ["-I", "-c", "from _pytest import _version; print(_version.__file__)"], { env });
      await copyFile(versionModule.toString().trim(), fixture.generatedVersion);
    }
    const versions = (await checked("uv", ["pip", "freeze", "--python", python], { cwd: workspace, env: venvEnv })).toString().trim().split("\n")
      .map(entry => entry.startsWith("pytest @ file:") ? "pytest (task archive)" : entry);
    await writeJson(fixture.ready, { schemaVersion: 1, taskId: config.taskId, taskVersion: config.taskVersion, baseCommit: config.fixture.baseCommit,
      pythonVersion: (await checked(python, ["--version"], { env })).toString().trim(), versions });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
