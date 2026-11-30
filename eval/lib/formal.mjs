import { constants } from "node:fs";
import { access, chmod, cp, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { installTask } from "../importers/materials.mjs";
import { batchTrials } from "./batch.mjs";
import { sharedBuildsRoot as builds } from "./build-access.mjs";
import { fixturePaths, makeGoldenHome, preparationEnvironment, readTask } from "./fixtures.mjs";
import { checked, evalRoot, git, id, inside, privateDirectory, readJson, repo, writeJson } from "./system.mjs";

export const formalRuns = "/Users/Shared/eidos-eval/runs";
const dependencyDirectory = path.join(path.dirname(builds), "task-dependencies");
const activeRunner = path.join(formalRuns, "runner-active");
const publishing = path.join(builds, ".publishing");

const ifMissing = error => {
  if (error.code === "ENOENT") return null;
  throw error;
};

async function readable(file) {
  try {
    await access(file, constants.R_OK);
    return true;
  } catch (error) {
    if (["EPERM", "EACCES"].includes(error.code)) return false;
    throw error;
  }
}

async function configureArchives(directory, taskIds, activeTask) {
  if (activeTask && !taskIds.includes(activeTask)) throw new Error("当前任务不在受测构建中");
  let activeArchive;
  for (const taskId of taskIds) {
    const { config } = await readTask(taskId);
    if (config.fixture.kind !== "git_archive") continue;
    const file = fixturePaths({ fixtures: directory }, taskId).archive;
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) throw new Error(`源码快照不是受控文件（${taskId}）`);
    await chmod(file, 0o600);
    if (taskId === activeTask) activeArchive = file;
  }
  if (activeArchive) await chmod(activeArchive, 0o644);
}

export async function checkFormalArchives(loaded, activeTask) {
  let expected;
  if (activeTask && (await readTask(activeTask)).config.fixture.kind === "git_archive") {
    expected = fixturePaths({ fixtures: loaded.fixtures }, activeTask).archive;
  }
  if (expected && !await readable(expected)) throw new Error(`请先开放当前任务的源码快照（${activeTask}）`);
  for (const build of await readdir(builds, { withFileTypes: true })) {
    if (!build.isDirectory() || build.name.startsWith(".")) continue;
    const directory = path.join(builds, build.name, "fixtures");
    for (const task of await readdir(directory, { withFileTypes: true }).catch(ifMissing) ?? []) {
      if (!task.isDirectory()) continue;
      const archive = path.join(directory, task.name, "source.tar");
      if (archive !== expected && await lstat(archive).catch(ifMissing) && await readable(archive)) {
        throw new Error(`其他任务的源码快照仍可读（${build.name}/${task.name}）`);
      }
    }
  }
}

async function copyCalibration(source, target, task) {
  const existing = await readJson(source.calibration).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing?.status !== "passed" || existing.taskVersion !== task.taskVersion) return;
  const { schemaVersion, taskId, taskVersion, baseCommit, graderId, status, at, revision } = existing;
  await writeJson(target.calibration, { schemaVersion, taskId, taskVersion, baseCommit, graderId, status, at, revision });
  await checked("/bin/chmod", ["0644", target.calibration]);
}

export async function stageFormalBuild({ roots, name, revision, taskIds, sessionBinding = "project" }) {
  if (!["project", "workspace"].includes(sessionBinding)) throw new Error("受测构建的会话绑定模式无效");
  const location = path.join(builds, id(name));
  const taskDependencies = path.join(dependencyDirectory, name);
  await mkdir(builds, { recursive: true, mode: 0o755 });
  await mkdir(dependencyDirectory, { recursive: true, mode: 0o755 });
  const env = await preparationEnvironment(roots);
  const fullRevision = (await checked(git, ["rev-parse", "--verify", `${revision ?? "HEAD"}^{commit}`], { cwd: repo, env })).toString().trim();
  const scratch = await mkdtemp(path.join(roots.runs, "freeze-f-"));
  const tempArchive = path.join(scratch, "build.tar");
  let made = false;
  let madeDependencies = false;
  try {
    await checked(git, ["archive", `--output=${tempArchive}`, fullRevision,
      "desktop", "runtime/eidos_runtime", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.main.json", "pyproject.toml", "uv.lock"], { cwd: repo, env });
    await mkdir(location, { mode: 0o700 });
    made = true;
    await mkdir(taskDependencies, { mode: 0o700 });
    madeDependencies = true;
    await checked("/usr/bin/tar", ["-xf", tempArchive, "-C", location], { env, timeoutMs: 120_000 });
    const store = (await checked("pnpm", ["store", "path"], { cwd: repo })).toString().trim();
    await checked("pnpm", ["install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
      { cwd: location, timeoutMs: 180_000 });
    await checked("pnpm", ["build:main"], { cwd: location, timeoutMs: 180_000 });
    // Keep the archive's Runtime and the compiled client. Source files used
    // only by the TypeScript build are unnecessary on the evaluation account.
    await rm(path.join(location, "desktop"), { recursive: true });
    for (const name of ["adapters", "agents", "bin", "importers", "lib", "suites", "tasks"]) {
      await cp(path.join(evalRoot, name), path.join(location, "eval", name), { recursive: true, filter: source => !path.basename(source).startsWith(".") });
    }
    const pythonRoot = path.join(location, "python");
    await cp(env.UV_PYTHON_INSTALL_DIR, pythonRoot, { recursive: true, verbatimSymlinks: true });
    const installEnv = { ...env, UV_PYTHON_INSTALL_DIR: pythonRoot, UV_PYTHON_PREFERENCE: "only-managed",
      UV_PYTHON_DOWNLOADS: "never", UV_LINK_MODE: "copy", UV_OFFLINE: "1" };
    // Preinstalled task packages must be readable without opening the evaluated product build.
    const taskPython = path.join(taskDependencies, "python");
    await cp(env.UV_PYTHON_INSTALL_DIR, taskPython, { recursive: true, verbatimSymlinks: true });
    const taskInstallEnv = { ...installEnv, UV_PYTHON_INSTALL_DIR: taskPython };
    const fixtures = path.join(location, "fixtures");
    await mkdir(fixtures, { mode: 0o700 });
    const pythonEnvironment = path.join(fixtures, "runtime-venv");
    await checked("uv", ["sync", "--locked", "--no-dev", "--python", "3.12.13"],
      { cwd: location, env: { ...installEnv, UV_PROJECT_ENVIRONMENT: pythonEnvironment }, timeoutMs: 180_000 });
    const python = path.join(pythonEnvironment, "bin", "python");
    const prior = await readJson(path.join(roots.fixtures ?? path.join(roots.runs, "fixtures"), "runtime.json"));
    const runtime = { ...prior, python, pythonVersion: (await checked(python, ["--version"], { env: installEnv })).toString().trim() };
    await writeJson(path.join(fixtures, "runtime.json"), runtime);
    for (const taskId of taskIds) {
      const { config } = await readTask(taskId);
      const source = fixturePaths(roots, taskId);
      const target = fixturePaths({ ...roots, fixtures, taskDependencies }, taskId);
      await mkdir(target.root, { mode: 0o700 });
      if (config.fixture.kind === "git_archive") {
        await mkdir(path.dirname(target.venv), { mode: 0o700 });
        await copyFile(source.archive, target.archive);
        await installTask(config, target, taskInstallEnv);
      }
      await copyCalibration(source, target, config);
    }
    const golden = await makeGoldenHome(location);
    const probeDirectory = path.join(roots.privateRoot, "_isolation");
    await privateDirectory(probeDirectory);
    const probePath = path.join(probeDirectory, `${name}.txt`);
    await writeFile(probePath, `Eidos evaluation sentinel ${randomUUID()}\n`, { flag: "wx", mode: 0o600 });
    const identity = { schemaVersion: 1, id: name, revision: fullRevision, maintainerUid: process.getuid(), sessionBinding,
      taskIds, privateRoot: roots.privateRoot, probePath, goldenHome: golden.files, taskDependencies };
    await writeJson(path.join(location, "build.json"), identity);
    await checked("/bin/chmod", ["-R", "a+rX,go-w", location]);
    await configureArchives(fixtures, taskIds);
    await checked("/bin/chmod", ["-R", "a+rX,go-w", taskDependencies]);
    console.log(location);
    return location;
  } catch (error) {
    if (made) await rm(location, { recursive: true, force: true });
    if (madeDependencies) await rm(taskDependencies, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function loadFormalBuild(build) {
  if (!path.isAbsolute(build ?? "")) throw new Error("F 通道需要提供受测构建绝对路径");
  const directory = await realpath(build);
  const [identity, info] = await Promise.all([readJson(path.join(directory, "build.json")), stat(directory)]);
  if (!inside(builds, directory) || path.basename(directory) !== identity.id || !info.isDirectory()
    || info.uid !== identity.maintainerUid || (info.mode & 0o022)) throw new Error("F 通道构建的路径或权限无效");
  const taskDependencies = identity.taskDependencies ?? null;
  if (taskDependencies) {
    if (taskDependencies !== path.join(dependencyDirectory, id(identity.id)) || await realpath(taskDependencies) !== taskDependencies) {
      throw new Error("F 通道任务依赖路径无效");
    }
    const dependencies = await lstat(taskDependencies);
    if (!dependencies.isDirectory() || dependencies.uid !== identity.maintainerUid || (dependencies.mode & 0o022)) {
      throw new Error("F 通道任务依赖权限无效");
    }
  }
  return { directory, identity, runtimeRoot: path.join(directory, "runtime"), fixtures: path.join(directory, "fixtures"), taskDependencies };
}

export async function formalRunnerRoots(build) {
  if (userInfo().username !== "eidoseval" || process.getuid() === 0) throw new Error("请以 eidoseval 标准账户运行");
  const groups = (await checked("/usr/bin/id", ["-Gn"])).toString().trim().split(/\s+/);
  if (groups.includes("admin") || groups.includes("wheel")) throw new Error("评测账户具有管理员组权限");
  const loaded = await loadFormalBuild(build);
  if (loaded.identity.maintainerUid === process.getuid() || loaded.directory !== await realpath(repo)) {
    throw new Error("F 通道必须从维护者冻结的构建运行");
  }
  return { runs: await privateDirectory(formalRuns), privateRoot: null, fixtures: loaded.fixtures,
    taskDependencies: loaded.taskDependencies, formal: loaded };
}

export async function publishFormalCalibrations({ roots, build, activeTask, plan }) {
  const info = await loadFormalBuild(build);
  if (info.identity.maintainerUid !== process.getuid()) throw new Error("只有构建维护者可以发布校准摘要");
  await mkdir(publishing, { mode: 0o700 });
  try {
    if (await lstat(activeRunner).catch(ifMissing)) throw new Error("请等当前 F 尝试退出再准备下一题");
    for (const taskId of info.identity.taskIds) {
      const { config, prompt } = await readTask(taskId);
      const publishedTask = path.join(info.directory, "eval", "tasks", taskId);
      const [deployed, deployedPrompt] = await Promise.all([readJson(path.join(publishedTask, "task.json")),
        readFile(path.join(publishedTask, config.promptFile), "utf8")]);
      if (!isDeepStrictEqual(config, deployed) || prompt !== deployedPrompt.trim()) throw new Error(`任务已变化（${taskId}）`);
      await copyCalibration(fixturePaths(roots, taskId), fixturePaths({ ...roots, fixtures: info.fixtures }, taskId), config);
    }
    await configureArchives(info.fixtures, info.identity.taskIds, activeTask);
    if (plan) {
      if (plan.lane !== "F" || plan.build.directory !== info.directory || plan.build.revision !== info.identity.revision
        || (plan.build.taskDependencies ?? null) !== info.taskDependencies
        || plan.tasks.some(task => !info.identity.taskIds.includes(task.config.taskId))) {
        throw new Error("批次计划与受测构建不匹配");
      }
      const directory = path.join(info.directory, "plans");
      await mkdir(directory, { mode: 0o755, recursive: true });
      const file = path.join(directory, `${id(plan.batch)}.json`);
      await writeJson(file, plan);
      await chmod(file, 0o644);
      console.log(file);
    }
  } finally {
    await rm(publishing, { recursive: true, force: true });
  }
}

export async function requireSealedFormalAttempts(roots) {
  const batches = path.join(roots.runs, "batches");
  for (const entry of await readdir(batches, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(batches, id(entry.name));
    const manifest = await readJson(path.join(directory, "manifest.json")).catch(ifMissing);
    if (!manifest) continue;
    if (manifest.lane !== "F" || manifest.batch !== entry.name) throw new Error("F 批次记录与证据目录不一致");
    for (const earlier of batchTrials(manifest)) {
      const evidence = path.join(directory, ...earlier.parts);
      const info = await lstat(evidence).catch(ifMissing);
      if (info && (!info.isDirectory() || info.uid !== roots.formal.identity.maintainerUid || (info.mode & 0o077) || await readable(evidence))) {
        throw new Error(`请先把尝试证据移交给维护者（${manifest.batch}/${earlier.label}）`);
      }
      const trialRoot = path.join(roots.runs, "trials", entry.name, ...earlier.parts);
      if (await lstat(trialRoot).catch(ifMissing)) throw new Error(`请先核对并清理中断尝试的工作区（${manifest.batch}/${earlier.label}）`);
    }
  }
}

export async function withFormalTrial(roots, plan, selection, run) {
  const trial = batchTrials({ taskIds: plan.tasks.map(task => task.config.taskId), repeat: plan.repeat, trialLayout: "numbered" })
    .find(row => row.label === selection);
  if (!trial) throw new Error("F 通道需要从计划选择一个 --trial 任务/trial-编号");
  await mkdir(activeRunner, { mode: 0o700 }).catch(error => {
    if (error.code === "EEXIST") throw new Error("另一个 F 尝试正在使用评测账户或仍需清理");
    throw error;
  });
  try {
    if (await lstat(publishing).catch(ifMissing)) throw new Error("维护者正在发布评测夹具");
    await checkFormalArchives(roots.formal, trial.taskId);
    await requireSealedFormalAttempts(roots);
    return await run();
  } finally {
    await rm(activeRunner, { recursive: true, force: true });
  }
}

export async function collectFormalBatch({ roots, batch }) {
  const relative = path.join("batches", id(batch));
  const input = path.join(formalRuns, relative);
  const output = path.join(roots.runs, relative);
  const manifest = await readJson(path.join(input, "manifest.json"));
  if (manifest.lane !== "F" || manifest.batch !== batch) throw new Error("只能交接 F 通道的对应批次");
  await mkdir(output, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(output, "manifest.json");
  const collected = await readJson(manifestPath).catch(ifMissing);
  if (collected && !isDeepStrictEqual(manifest, collected)) throw new Error("目标批次与 F 证据不一致");
  if (!collected) await writeJson(manifestPath, manifest);
  for (const trial of batchTrials(manifest)) {
    const from = path.join(input, ...trial.parts);
    const to = path.join(output, ...trial.parts);
    const info = await lstat(from).catch(ifMissing);
    if (!info) continue;
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
      throw new Error(`请先移交 F 尝试目录（${trial.label}）`);
    }
    if (await lstat(to).catch(ifMissing)) continue;
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(path.join(path.dirname(to), ".collect-"));
    try {
      const copy = path.join(scratch, "evidence");
      await cp(from, copy, { recursive: true, filter: async source => {
        const entry = await lstat(source);
        if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) throw new Error("批次证据存在非普通文件");
        if (/^models\.json$|^\.models-.*\.tmp$/.test(path.basename(source))) throw new Error("批次证据中包含模型配置");
        return true;
      } });
      await rename(copy, to);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  console.log(output);
  return output;
}
