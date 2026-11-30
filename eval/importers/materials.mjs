import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { archive, extract, fixturePaths, preparationEnvironment, readTask, workingCopy } from "../lib/fixtures.mjs";
import { checked, evalRoot, git, readJson, repo, writeJson } from "../lib/system.mjs";

const astWarning = "ignore:ast.:DeprecationWarning";
const verifiedDataset = "princeton-nlp/SWE-bench_Verified";
const atlasDataset = "ArtificialAnalysis/SWE-Atlas-QnA-AA";
const checkoutUrl = repoName => `https://github.com/${repoName}.git`;
const publicPrompt = value => value.replaceAll("\r\n", "\n").replace(/[\t ]+$/gm, "").trim();
const pythonBuild = ["setuptools==69.5.1", "wheel==0.43.0"];
const repositoryProfiles = new Map([
  ["pytest-dev/pytest", {
    paths: ["src/_pytest", "src/pytest"], pythonPath: "src", pythonWarnings: astWarning, versions: ["7.2"],
    requirements: [...pythonBuild, "attrs==23.2.0", "iniconfig==2.0.0", "packaging==23.2", "pluggy==1.5.0", "py==1.11.0",
      "exceptiongroup==1.2.2", "tomli==2.0.1", "hypothesis==6.112.0", "setuptools-scm==8.1.0",
      "requests==2.32.3", "pexpect==4.9.0", "argcomplete==3.5.1", "xmlschema==3.4.1"],
  }],
  ["pylint-dev/pylint", {
    paths: ["pylint"], pythonPath: ".", versions: ["3.0"],
    requirements: [...pythonBuild, "pytest==7.4.4", "astroid==3.0.3", "dill==0.3.8", "isort==5.13.2",
      "mccabe==0.7.0", "platformdirs==4.3.8", "tomlkit==0.13.2", "typing-extensions==4.16.0"],
  }],
]);
const readRow = `
import json, sys
import pyarrow.parquet as pq
table = pq.read_table(sys.argv[1], filters=[(sys.argv[2], "=", sys.argv[3])])
if table.num_rows != 1:
    raise SystemExit("Expected exactly one dataset row")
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
    warnings = ["-W", config["pythonWarnings"]] if config.get("pythonWarnings") else []
    raise SystemExit(pytest.main(["-q", "-p", "no:cacheprovider",
                                 *warnings, "--junitxml=" + sys.argv[2], *group]))
`;

async function datasetAsset(roots, source, asset, env) {
  if (![verifiedDataset, atlasDataset].includes(source.dataset) || !/^[a-f0-9]{40}$/.test(source.revision)) {
    throw new Error("需要固定的评测数据集版本");
  }
  const directory = path.join(roots.privateRoot, "_datasets");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${source.dataset.split("/")[1]}-${source.revision}-${path.basename(asset)}`);
  const ready = await stat(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (ready?.isFile() && ready.size > 0) return file;
  const staging = await mkdtemp(path.join(directory, "fetch-"));
  try {
    const download = path.join(staging, "download");
    await checked("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "2", "--max-filesize", "50000000", "--output", download,
      `https://huggingface.co/datasets/${source.dataset}/resolve/${source.revision}/${asset}`], { env, timeoutMs: 180_000 });
    await rename(download, file);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return file;
}

async function datasetRow(roots, source, column, value, env) {
  const parquet = await datasetAsset(roots, source, "data/test-00000-of-00001.parquet", env);
  return JSON.parse(await checked("uv", ["run", "--isolated", "--no-project", "--python", source.python, "--with", "pyarrow==19.0.1",
    "python", "-I", "-c", readRow, parquet, column, value], { env, timeoutMs: 600_000 }));
}

async function fetchArchive(fixture, repository, commit, env) {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("公开仓库或提交无效");
  const staging = await mkdtemp(path.join(fixture.material, "import-"));
  try {
    const upstream = path.join(staging, "upstream");
    await checked(git, ["init", "--bare", "--quiet", upstream], { env });
    await checked(git, ["-C", upstream, "fetch", "--depth=1", "--no-tags", checkoutUrl(repository), commit], { env, timeoutMs: 240_000 });
    await archive(upstream, commit, fixture.archive, env);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function prepareEidosMaterials(config, fixture, env) {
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

export function repairVerifiedRegressions(value) {
  const repairs = [];
  const tests = selectors(value).map(node => {
    const bracket = node.indexOf("[");
    if (bracket === -1 || node.endsWith("]")) return node;
    // Upstream clipped some parameter IDs at spaces. Run all parameters
    // of the corresponding test instead of skipping the clipped case.
    const wholeTest = node.slice(0, bracket);
    repairs.push({ upstream: node, selected: wholeTest });
    return wholeTest;
  });
  const wholeTests = new Set(repairs.map(item => item.selected));
  return { tests: [...new Set(tests.filter(node => !node.includes("[") || !wholeTests.has(node.split("[")[0])))], repairs };
}

async function prepareSweMaterials(roots, fixture, env, taskId, source, instance) {
  const publicDir = path.join(evalRoot, "tasks", taskId);
  if (instance) source.instanceId = instance;
  const row = await datasetRow(roots, source, "instance_id", source.instanceId, env);
  const profile = repositoryProfiles.get(row.repo);
  if (!profile?.versions.includes(row.version) || !row.problem_statement?.trim() || !row.patch || !row.test_patch) {
    throw new Error("Verified 题目缺少材料或依赖配置");
  }
  const regressions = repairVerifiedRegressions(row.PASS_TO_PASS);
  const review = await readJson(path.join(fixture.material, "reviewed-selectors.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (review && (review.instanceId !== source.instanceId || review.baseCommit !== row.base_commit || review.datasetRevision !== source.revision)) {
    throw new Error("私有测试分组校对记录与公开题版本不一致");
  }
  const groups = review ? { FAIL_TO_PASS: selectors(review.groups.FAIL_TO_PASS), PASS_TO_PASS: selectors(review.groups.PASS_TO_PASS) }
    : { FAIL_TO_PASS: selectors(row.FAIL_TO_PASS), PASS_TO_PASS: regressions.tests };
  await fetchArchive(fixture, row.repo, row.base_commit, env);
  const legacy = taskId === "swe-pytest";
  const config = externalTask(taskId, source, row.repo, row.base_commit, "code_change",
    legacy ? "swe-pytest-macos-v1" : `${taskId}-macos-v1`);
  const grader = {
    schemaVersion: 1, graderId: config.graderId, allowedSources: profile.paths, pythonPath: profile.pythonPath, testPatch: true,
    ...(legacy && { previousTaskVersions: { [`1@${source.revision}`]: config.graderId } }),
    pythonWarnings: profile.pythonWarnings, timeoutSeconds: 300, groups,
    datasetRevision: source.revision, instanceId: source.instanceId, baseCommit: row.base_commit, canary: config.canary,
    nodeSelectorRepairs: regressions.repairs, selectorReview: review?.reason,
  };
  const warnings = profile.pythonWarnings ? ` PYTHONWARNINGS=${profile.pythonWarnings}` : "";
  await Promise.all([
    writeFile(path.join(fixture.material, "reference.patch"), row.patch, { mode: 0o600 }),
    writeFile(path.join(fixture.material, "hidden-tests.patch"), row.test_patch, { mode: 0o600 }),
    writeFile(path.join(fixture.material, "grader.py"), pytestDriver, { mode: 0o600 }),
    writeJson(path.join(fixture.material, "grader.json"), grader),
    writeFile(path.join(publicDir, "prompt.md"), `${publicPrompt(row.problem_statement)}\n\nLocal fixture: dependencies are already installed. Run \`PYTHONPATH=${profile.pythonPath}${warnings} python -m pytest\` with your test selectors.\n`),
    writeJson(path.join(publicDir, "task.json"), config),
    writeJson(path.join(publicDir, "provenance.json"), { ...source, repository: row.repo, version: row.version, baseCommit: row.base_commit }),
  ]);
  await workingCopy(roots, { ...fixture, generatedVersion: null }, async copy => {
    const target = path.join(copy.workspace, profile.paths[0], "__init__.py");
    await writeFile(target, Buffer.concat([await readFile(target), Buffer.from("\n# The issue still needs a behavior change.\n")]));
    await writeFile(path.join(fixture.material, "incomplete.patch"), await checked(git, ["diff", "--"], { cwd: copy.workspace, env: copy.env }), { mode: 0o600 });
  });
  return config;
}

function externalTask(taskId, source, repoName, commit, kind, graderId) {
  const legacy = taskId === "swe-pytest";
  return {
    schemaVersion: 1, taskId, taskVersion: `${legacy ? 2 : 1}@${source.revision}`, kind,
    source: kind === "qa" ? "swe_atlas_qna" : "swe_bench_verified", comparability: "macos_adapted",
    split: "development", promptFile: "prompt.md", fixture: { kind: "git_archive", repository: checkoutUrl(repoName), baseCommit: commit, python: source.python },
    environment: "macos_native", networkPolicy: "none", memoryMode: "off", expectedRunStatus: ["succeeded"], interactionPolicy: "fixed_inputs_only",
    budget: { agentSeconds: kind === "qa" ? 900 : 600, maxModelCalls: kind === "qa" ? 150 : 100, diskMiB: 3072 }, graderId,
    canary: legacy ? "eidos-eval-stage-zero-swe-pytest-01" : `eidos-eval-seed-${taskId}`,
  };
}

async function prepareAtlasMaterials(roots, fixture, env, taskId, source) {
  const row = await datasetRow(roots, source, "task_id", source.instanceId, env);
  if (!row.prompt?.trim() || !row.reference_answer?.trim()) throw new Error("Atlas 题目材料缺失");
  const criteria = JSON.parse(row.rubric).map(value => {
    const polarity = value.annotations?.type;
    if (!["positive hli verifier", "negative hli verifier"].includes(polarity)) throw new Error("Atlas 评分条目标记无效");
    return { id: value.id, title: value.title.replace(/^\d+(?:\.\d+)*\s*:?\s+/, ""), positive: polarity === "positive hli verifier" };
  });
  if (!criteria.length || new Set(criteria.map(value => value.id)).size !== criteria.length) throw new Error("Atlas 评分条目无效");
  await fetchArchive(fixture, row.repository_url, row.repository_base_commit, env);
  const config = externalTask(taskId, source, row.repository_url, row.repository_base_commit, "qa", "atlas-rubric-v1");
  const publicDir = path.join(evalRoot, "tasks", taskId);
  const upstreamJudge = await datasetAsset(roots, source, "rubric_evaluation_config.yaml", env);
  await Promise.all([
    writeFile(path.join(publicDir, "prompt.md"), `${publicPrompt(row.prompt)}\n`),
    writeJson(path.join(publicDir, "task.json"), config),
    writeJson(path.join(fixture.material, "rubric.json"), { criteria, reference: row.reference_answer, source, baseCommit: config.fixture.baseCommit, canary: config.canary }),
    copyFile(upstreamJudge, path.join(fixture.material, "rubric_evaluation_config.yaml")),
  ]);
  return config;
}

export async function prepare(roots, taskIds, { online, instance } = {}) {
  if (instance && (!online || taskIds.length !== 1)) throw new Error("更换候选题需要 prepare --online --task TASK");
  const environment = await preparationEnvironment(roots);
  const proxyNames = ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  const onlineProxy = Object.fromEntries(proxyNames.filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const env = { ...environment, ...(online ? onlineProxy : { UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never" }) };
  const stages = roots.fixtures ?? path.join(roots.runs, "fixtures");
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
    const source = await readJson(path.join(evalRoot, "tasks", taskId, "source.json")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (source && !online) throw new Error("公开题库准备需要在已授权的终端运行 prepare --online");
    const fixture = fixturePaths(roots, taskId);
    await Promise.all([fixture.root, fixture.material].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
    await rm(fixture.calibration, { force: true });
    await rm(fixture.ready, { force: true });
    let config = source ? null : (await readTask(taskId)).config;
    if (source?.dataset === verifiedDataset) config = await prepareSweMaterials(roots, fixture, env, taskId, source, instance);
    else if (source?.dataset === atlasDataset) config = await prepareAtlasMaterials(roots, fixture, env, taskId, source);
    else if (config?.source === "eidos_history") await prepareEidosMaterials(config, fixture, env);
    else if (config?.fixture.kind !== "scratch") throw new Error("任务的夹具来源不受支持");
    if (config.fixture.kind !== "scratch") await installTask(config, fixture, env);
    console.log(`已准备 ${taskId}`);
  }
}

export async function installTask(config, fixture, env) {
  const venvEnv = { ...env, UV_PROJECT_ENVIRONMENT: fixture.venv };
  const timeoutMs = 900_000;
  const python = path.join(fixture.venv, "bin", "python");
  const root = await mkdtemp(path.join(fixture.root, "setup-"));
  try {
    const workspace = path.join(root, "workspace");
    await extract(fixture.archive, workspace, env);
    if (config.source === "eidos_history") {
      await checked("uv", ["sync", "--locked", "--python", config.fixture.python], { cwd: workspace, env: venvEnv, timeoutMs });
    } else if (config.kind === "qa") {
      await checked("uv", ["venv", "--clear", "--python", config.fixture.python, fixture.venv], { cwd: workspace, env: venvEnv, timeoutMs });
    } else {
      const { repository, version, archiveBuildVersion } = await readJson(path.join(evalRoot, "tasks", config.taskId, "provenance.json"));
      const profile = repositoryProfiles.get(repository ?? "pytest-dev/pytest");
      if (!profile) throw new Error("缺少公开题的依赖配置");
      await checked("uv", ["venv", "--clear", "--python", config.fixture.python, fixture.venv], { cwd: workspace, env: venvEnv, timeoutMs });
      await checked("uv", ["pip", "install", "--python", python, ...profile.requirements], { cwd: workspace, env: venvEnv, timeoutMs });
      if (fixture.generatedVersion) {
        await checked("uv", ["pip", "install", "--python", python, "--no-build-isolation", "--no-deps", "."],
          { cwd: workspace, env: { ...venvEnv, SETUPTOOLS_SCM_PRETEND_VERSION: archiveBuildVersion ?? `${version}.0` }, timeoutMs });
        // setuptools-scm generates this module in the wheel but it is absent from git archive.
        const versionModule = await checked(python, ["-I", "-c", "from _pytest import _version; print(_version.__file__)"], { env });
        await copyFile(versionModule.toString().trim(), fixture.generatedVersion);
        await checked("uv", ["pip", "uninstall", "--python", python, "pytest"], { env: venvEnv, timeoutMs });
      }
    }
    const versions = (await checked("uv", ["pip", "freeze", "--python", python], { cwd: workspace, env: venvEnv })).toString().trim().split("\n")
      .map(entry => entry.startsWith("pytest @ file:") ? "pytest (task archive)" : entry);
    await writeJson(fixture.ready, { schemaVersion: 1, taskId: config.taskId, taskVersion: config.taskVersion, baseCommit: config.fixture.baseCommit,
      pythonVersion: (await checked(python, ["--version"], { env })).toString().trim(), versions });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
