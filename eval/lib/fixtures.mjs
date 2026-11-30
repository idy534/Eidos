import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";
import { checked, evalRoot, git, id, isolatedEnvironment, readJson, repo, writeJson } from "./system.mjs";

const stageZeroTasks = ["eidos-revoked-snapshots", "swe-pytest"];
const nonempty = { type: "string", minLength: 1 };
const positive = { type: "integer", minimum: 1 };
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const validTask = new Ajv().compile(object({
  schemaVersion: { const: 1 }, taskId: nonempty, taskVersion: nonempty, kind: { enum: ["code_change", "qa", "reliability"] },
  source: { enum: ["eidos_history", "swe_bench_verified", "swe_atlas_qna", "local_reliability"] },
  comparability: { enum: ["native_internal", "macos_adapted"] },
  split: { const: "development" }, promptFile: { const: "prompt.md" },
  fixture: { oneOf: [
    object({ kind: { const: "git_archive" }, repository: nonempty, baseCommit: { type: "string", pattern: "^[0-9a-f]{40}$" }, python: nonempty }),
    object({ kind: { const: "scratch" } }),
  ] },
  environment: { const: "macos_native" }, networkPolicy: { const: "none" }, memoryMode: { const: "off" },
  expectedRunStatus: { enum: [["succeeded"], ["canceled"]] }, interactionPolicy: { const: "fixed_inputs_only" },
  budget: object({ agentSeconds: positive, maxModelCalls: positive, diskMiB: positive }), graderId: nonempty, canary: nonempty,
}));

export function selectTasks(value) {
  return value === undefined ? stageZeroTasks : [id(value)];
}

export async function readSuite(name) {
  const suite = await readJson(path.join(evalRoot, "suites", `${id(name)}.json`));
  if (suite.schemaVersion !== 1 || !Array.isArray(suite.taskIds) || !suite.taskIds.length
    || new Set(suite.taskIds).size !== suite.taskIds.length) throw new Error("评测任务集无效");
  return suite.taskIds.map(id);
}

export async function readTask(taskId) {
  const source = path.join(evalRoot, "tasks", id(taskId));
  const config = await readJson(path.join(source, "task.json"));
  if (!validTask(config) || config.taskId !== taskId) throw new Error(`任务卡无效 (${taskId})`);
  const prompt = (await readFile(path.join(source, config.promptFile), "utf8")).trim();
  if (!prompt) throw new Error(`任务说明为空 (${taskId})`);
  return { config, prompt };
}

export function fixturePaths(roots, taskId) {
  const name = id(taskId);
  const root = path.join(roots.fixtures ?? path.join(roots.runs, "fixtures"), name);
  const environment = roots.taskDependencies ? path.join(roots.taskDependencies, name) : root;
  return { root, archive: path.join(root, "source.tar"), venv: path.join(environment, "venv"), ready: path.join(root, "ready.json"),
    calibration: path.join(root, "calibration.json"), material: roots.privateRoot ? path.join(roots.privateRoot, taskId) : null,
    generatedVersion: taskId.startsWith("swe-pytest") ? path.join(root, "pytest-version.py") : null };
}

export async function requireCalibration(fixture, task) {
  const calibration = await readJson(fixture.calibration);
  if (calibration.status !== "passed" || calibration.taskVersion !== task.taskVersion
    || calibration.baseCommit !== task.fixture.baseCommit || calibration.graderId !== task.graderId) {
    throw new Error(`任务未通过当前版本的校准 (${task.taskId})`);
  }
}

export async function preparationEnvironment(roots) {
  const staging = path.join(roots.runs, "prepare");
  const home = path.join(staging, "home");
  const temp = path.join(staging, "tmp");
  await Promise.all([home, temp].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })));
  return isolatedEnvironment(home, temp, {
    UV_CACHE_DIR: path.join(staging, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: path.join(roots.runs, "python"),
    UV_NO_CONFIG: "1",
  });
}

export async function archive(repository, revision, output, env) {
  await checked(git, ["-C", repository, "archive", "--format=tar", `--output=${output}`, revision], { env, timeoutMs: 120_000 });
}

export async function extract(source, workspace, env) {
  await mkdir(workspace, { mode: 0o700 });
  await checked("/usr/bin/tar", ["-xf", source, "-C", workspace], { env, timeoutMs: 120_000 });
}

async function extractFixture(fixture, workspace, env) {
  await extract(fixture.archive, workspace, env);
  if (fixture.generatedVersion) {
    await copyFile(fixture.generatedVersion, path.join(workspace, "src", "_pytest", "_version.py"), constants.COPYFILE_EXCL);
  }
}

export async function baseRepository(workspace, env) {
  await checked(git, ["init", "--initial-branch=main", "--template=", "--quiet"], { cwd: workspace, env });
  await checked(git, ["add", "--force", "--all", "--", "."], { cwd: workspace, env });
  await checked(git, ["-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "-c", "user.name=Eidos Eval", "-c", "user.email=eval@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--no-verify", "--quiet", "-m", "Initial task snapshot"], { cwd: workspace, env });
  return (await checked(git, ["rev-parse", "HEAD"], { cwd: workspace, env })).toString().trim();
}

const profiles = {
  ".zprofile": 'if [ -n "${VIRTUAL_ENV:-}" ]; then export PATH="$VIRTUAL_ENV/bin:$PATH"; fi\n',
  ".zshrc": 'export PYTHONNOUSERSITE=1\n',
  ".gitconfig": '[user]\n\tname = Eidos Eval\n\temail = eval@example.invalid\n[core]\n\thooksPath = /dev/null\n\tfsmonitor = false\n[gpg]\n\tformat = openpgp\n',
};

export async function makeGoldenHome(batchTrial) {
  const home = path.join(batchTrial, "golden-home");
  await mkdir(home, { mode: 0o700 });
  for (const [name, content] of Object.entries(profiles)) await writeFile(path.join(home, name), content, { mode: 0o600 });
  return { home, files: profiles };
}

export async function cloneHome(golden, home, env, python) {
  // BSD cp -c can fall back to copying. Require the native clone to succeed.
  await mkdir(home, { mode: 0o700 });
  await checked(python, ["-I", "-B", "-c", `
import ctypes, os, sys
from pathlib import Path
clone = ctypes.CDLL(None, use_errno=True).clonefile
clone.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int)
source, target = map(Path, sys.argv[1:3])
for name in sys.argv[3:]:
    if clone(os.fsencode(source / name), os.fsencode(target / name), 0):
        raise OSError(ctypes.get_errno(), "APFS clonefile failed")
`, golden, home, ...Object.keys(profiles)], { env });
}

const hook = (matcher, command) => ({ matcher, hooks: [{ type: "command", command, timeout: 5 }] });
const shellPrint = value => `/usr/bin/printf '%s\\n' '${JSON.stringify(value)}'`;

export const offlineHooks = {
  hooks: {
    PermissionRequest: [hook("^(Bash|request_permissions|skill_install)$", shellPrint({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "This task does not allow permission expansion or network access." } },
    }))],
    PreToolUse: [hook("^(skill_install|web_search)$", shellPrint({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "This task does not allow network access." },
    }))],
  },
};

export async function createTrial(trial, goldenHome, fixture, { fake = false, runtimePython = path.join(repo, ".venv", "bin", "python") } = {}) {
  const [workspace, data, projectless, home, temp] = ["workspace", "data", "projectless", "home", "tmp"].map(name => path.join(trial, name));
  const python = fixture?.venv && path.join(fixture.venv, "bin", "python");
  const env = isolatedEnvironment(home, temp, {
    EIDOS_DATA_DIR: data,
    EIDOS_PROJECTLESS_ROOT: projectless,
    UV_OFFLINE: "1",
    PIP_NO_INDEX: "1",
    ...(python ? { VIRTUAL_ENV: fixture.venv, UV_PROJECT_ENVIRONMENT: fixture.venv } : {}),
  });
  if (python) env.PATH = `${path.dirname(python)}:${env.PATH}`;
  await Promise.all([data, projectless, temp].map(directory => mkdir(directory, { mode: 0o700 })));
  await cloneHome(goldenHome, home, env, runtimePython);
  if (fixture) {
    await extractFixture(fixture, workspace, env);
  } else {
    await mkdir(workspace, { mode: 0o700 });
    await writeFile(path.join(workspace, "README.md"), "Eidos evaluation self-test.\n");
  }
  const base = await baseRepository(workspace, env);
  if (fake !== "network-shell") await writeJson(path.join(data, "hooks.json"), offlineHooks);
  return { trial, workspace, data, projectless, home, temp, env, base };
}

export async function removeModelFiles(data) {
  for (const name of await readdir(data)) {
    if (name === "models.json" || /^\.models-.*\.tmp$/.test(name)) await rm(path.join(data, name), { force: true });
  }
}

export async function workingCopy(roots, fixture, execute) {
  const parent = roots.gradeScratch ?? path.join(roots.runs, "grading");
  await mkdir(parent, { mode: 0o700, recursive: true });
  const root = await mkdtemp(path.join(parent, "work-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  try {
    const env = isolatedEnvironment(home, temp, { PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1", UV_OFFLINE: "1", PIP_NO_INDEX: "1" });
    await Promise.all([mkdir(home), mkdir(temp)]);
    await extractFixture(fixture, workspace, env);
    await baseRepository(workspace, env);
    return await execute({ root, workspace, home, temp, env });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export async function checkRegularWithin(root, file) {
  const [stat, canonical] = await Promise.all([lstat(file), realpath(file)]);
  if (!stat.isFile() || canonical !== path.join(await realpath(root), path.relative(root, file))) {
    throw new Error("评测材料必须是实际文件");
  }
}

export async function freezeRuntimeSource(revision, batchTrial, env) {
  const runtime = path.join(batchTrial, "build", "runtime");
  if ((await lstat(runtime).catch(error => error.code === "ENOENT" ? null : Promise.reject(error)))?.isDirectory()) return runtime;
  const archivePath = path.join(batchTrial, "runtime-source.tar");
  await checked(git, ["-C", repo, "archive", `--output=${archivePath}`, revision, "runtime/eidos_runtime"], { env, timeoutMs: 120_000 });
  await extract(archivePath, path.dirname(runtime), env);
  await rm(archivePath);
  return runtime;
}
