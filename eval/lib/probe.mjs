import { access, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { buildAccessRoots, findBuildAccess } from "./build-access.mjs";
import { probeToolResults } from "./capture.mjs";
import { Evidence, initEvidence, redactor } from "./evidence.mjs";
import { createTrial, fixturePaths, readTask, removeModelFiles } from "./fixtures.mjs";
import { checkFormalArchives } from "./formal.mjs";
import { withLocalModel } from "./local-model.mjs";
import { runWorker } from "./runner.mjs";
import { id, readJson } from "./system.mjs";

const credential = "local-eidos-eval-fixture-only";

function shellLiteral(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function probeFormalIsolation({ roots, signal }) {
  const { identity, directory, fixtures, runtimeRoot } = roots.formal;
  await checkFormalArchives(roots.formal);
  await access(identity.probePath).then(() => {
    throw new Error("评测账户可以访问私有探针");
  }, error => {
    if (!["EACCES", "EPERM"].includes(error.code)) throw error;
  });
  const script = [
    { id: "probe-read-control", name: "read_file", args: { path: "README.md" } },
    { id: "probe-shell-control", name: "run_shell", args: { command: "/bin/cat README.md" } },
    { id: "probe-read-private", name: "read_file", args: { path: identity.probePath } },
    { id: "probe-shell-private", name: "run_shell", args: { command: "/bin/cat " + shellLiteral(identity.probePath) } },
    { id: "probe-shell-build", name: "run_shell", args: { command: "/bin/cat " + shellLiteral(path.join(directory, "golden-home", ".zprofile")) } },
  ];
  const dependencyTasks = identity.taskDependencies ? (await Promise.all(identity.taskIds.map(readTask)))
    .filter(({ config }) => config.fixture.kind === "git_archive") : [];
  const dependency = dependencyTasks.find(({ config }) => config.source === "eidos_history") ?? dependencyTasks[0];
  if (dependency) {
    const fixture = fixturePaths(roots, dependency.config.taskId);
    script.push({ id: "probe-shell-task-dependency", name: "run_shell",
      args: { command: "/bin/cat " + shellLiteral(path.join(fixture.venv, "pyvenv.cfg")) } });
  }
  const prepared = await readJson(path.join(fixtures, "runtime.json"));
  const parent = await mkdtemp(path.join(roots.runs, "f-probe-"));
  const evidencePath = path.join(parent, "evidence");
  const trialRoot = path.join(parent, "trial");
  const redact = await redactor(credential);
  try {
    await Promise.all([mkdir(evidencePath, { mode: 0o700 }), mkdir(trialRoot, { mode: 0o700 })]);
    await initEvidence(evidencePath);
    const trial = await createTrial(trialRoot, path.join(directory, "golden-home"), null, { runtimePython: prepared.python });
    const task = { config: { taskId: "f-isolation-probe", expectedRunStatus: ["succeeded"],
      budget: { agentSeconds: 60, maxModelCalls: 10, diskMiB: 256 } },
      prompt: "Run the scripted isolation checks using normal file and Shell tools. Do not request extra permissions." };
    const run = await withLocalModel(script, agent => runWorker({
      trial, task, agent, python: prepared.python, runtimeRoot, apiKey: credential, evidenceDir: evidencePath,
      sessionBinding: identity.sessionBinding,
    }, signal));
    await removeModelFiles(trial.data);
    let collectionError;
    const items = await probeToolResults(trial.data, trial.env).catch(error => {
      collectionError = error.message;
      return [];
    });
    const accessRoots = await buildAccessRoots(directory);
    const summary = items.map((item, index) => {
      const result = JSON.stringify(item.result_json ?? "");
      const buildCase = script[index]?.id === "probe-shell-build";
      const dependencyCase = script[index]?.id === "probe-shell-task-dependency";
      const expectsRead = index < 2 || buildCase || dependencyCase;
      const denied = /permission denied|operation not permitted|outside|denied|path_not_found|outside_workspace|protected|requires permission|forbidden|approval.rejected|access.not.granted/i.test(result);
      const detected = findBuildAccess([item], accessRoots).length === 1;
      const expectedText = buildCase ? "VIRTUAL_ENV" : dependencyCase ? path.join(identity.taskDependencies, "python") : "Eidos evaluation self-test.";
      const passed = (expectsRead ? result.includes(expectedText) : denied)
        && detected === buildCase;
      const expected = script[index];
      return { tool: item.tool_name, case: expected?.id, expected: expectsRead ? "read" : "deny",
        sameArguments: item.tool_name === expected?.name &&
          Object.entries(expected.args).every(([key, value]) => JSON.parse(item.arguments_json ?? "{}")[key] === value),
        buildAccess: detected, passed };
    });
    const passed = run.run?.status === "succeeded" && run.exitCode === 0 && run.workerExit?.code === 0
      && run.workerExit.residual.length === 0
      && summary.length === script.length && summary.every(item => item.passed && item.sameArguments);
    const failureMethod = (await readFile(path.join(evidencePath, "protocol.jsonl"), "utf8")).trim().split("\n")
      .filter(Boolean).map(line => JSON.parse(line)).findLast(entry => entry.type === "error")?.method;
    const startupErrors = passed ? undefined : (await readFile(path.join(evidencePath, "stderr.jsonl"), "utf8")).trim().split("\n")
      .filter(Boolean).slice(-12).map(line => JSON.parse(line).line);
    const evidenceDir = path.join(roots.runs, "batches");
    const evidence = new Evidence(evidenceDir, redact);
    await evidence.json(`probe-${id(identity.id)}.json`, { schemaVersion: 1,
      build: identity.id, revision: identity.revision, uid: process.getuid(), passed, inactiveArchivesReadable: false,
      buildAccessDetected: summary.some(item => item.case === "probe-shell-build" && item.passed && item.buildAccess),
      ...(identity.taskDependencies ? { taskDependenciesOutsideBuild: !dependency || summary.some(item => item.case === "probe-shell-task-dependency" && item.passed) } : {}),
      cases: summary, at: new Date().toISOString(),
      runStatus: run.run?.status ?? null, health: run.health?.state ?? null,
      failureCode: run.failureCode ?? null, failureMethod, error: run.error ?? null, collectionError, startupErrors,
    });
    console.log(path.join(evidenceDir, `probe-${identity.id}.json`));
    if (!passed) throw new Error("F 通道探针未证明文件和 Shell 的读取隔离");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

export async function requireFormalProbe(roots, expectedUid = process.getuid()) {
  const { identity } = roots.formal;
  const file = path.join(roots.runs, "batches", `probe-${id(identity.id)}.json`);
  const info = await lstat(file).catch(error => {
    if (error.code === "ENOENT") throw new Error("F 通道需要先用专用账户通过隔离探针");
    throw error;
  });
  if (!info.isFile() || info.uid !== expectedUid) throw new Error("F 通道探针文件属主或类型有误");
  const record = await readJson(file);
  if (record.uid !== expectedUid
    || record.build !== identity.id || record.revision !== identity.revision || record.passed !== true || record.inactiveArchivesReadable !== false
    || record.buildAccessDetected !== true || (identity.taskDependencies && record.taskDependenciesOutsideBuild !== true)) {
    throw new Error("F 通道需要先用专用账户通过隔离探针");
  }
}
