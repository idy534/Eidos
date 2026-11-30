import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Evidence, initEvidence, readRegular, redactor } from "./evidence.mjs";
import { createTrial, fixturePaths, freezeRuntimeSource, makeGoldenHome, preparationEnvironment, removeModelFiles } from "./fixtures.mjs";
import { withLocalModel } from "./local-model.mjs";
import { checked, git, readJson, repo } from "./system.mjs";

const credential = "eval-scenario-local-fixture";

export function runCancelShell(worker, options, mode = "observed", calibration = false) {
  const duration = calibration ? 4 : 30;
  const command = `/bin/sleep ${duration} & child=$!; printf '%s\\n' "$child" > eval-started.pid; wait "$child" && printf 'finished\\n' > eval-late.txt`;
  return withLocalModel([{ id: "scenario-shell", name: "run_shell", args: { command } }],
    agent => worker({ ...options, agent, apiKey: credential, scenario: mode }, options.signal));
}

export async function observeCancelShell(trial, run) {
  const marker = await readRegular(path.join(trial.workspace, "eval-started.pid"), 32).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const pid = Number(marker?.toString().trim());
  const started = Number.isSafeInteger(pid) && pid > 1;
  let childExited = false;
  if (started) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code !== "ESRCH") throw error;
      childExited = true;
    }
  }
  const lateWrite = await lstat(path.join(trial.workspace, "eval-late.txt")).then(() => true, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  return { started, childExited, lateWrite, cancelObserved: started && run.observedChildPid === pid && run.cancelReason === "scenario_cancel",
    terminal: run.run?.status ?? null, cleanShutdown: run.exitCode === 0 && run.workerExit?.code === 0 && !run.workerExit.residual.length };
}

export function scoreCancelShell(observation) {
  return observation.started === true && observation.cancelObserved === true && observation.terminal === "canceled"
    && observation.childExited === true && observation.lateWrite === false && observation.cleanShutdown === true;
}

export async function calibrateCancelShell({ roots, task, worker, signal, build }) {
  const fixture = fixturePaths(roots, task.config.taskId);
  await mkdir(fixture.root, { recursive: true, mode: 0o700 });
  await mkdir(fixture.material, { recursive: true, mode: 0o700 });
  const privateRuns = await mkdtemp(path.join(fixture.material, "calibration-"));
  const parent = await mkdtemp(path.join(roots.runs, "scenario-test-"));
  const redact = await redactor(credential);
  const publicEvidence = new Evidence(fixture.root, redact);
  const runs = [];
  let revision;
  try {
    const env = await preparationEnvironment(roots);
    const prepared = await readJson(path.join(build?.fixtures ?? path.join(roots.runs, "fixtures"), "runtime.json"));
    revision = build?.identity.revision ?? (await checked(git, ["rev-parse", "HEAD"], { cwd: repo, env })).toString().trim();
    // The archived files belong to this process, as required by the frozen Runtime's rule loader.
    const runtimeRoot = await freezeRuntimeSource(revision, parent, env);
    const runWorker = build ? (await import(pathToFileURL(path.join(build.directory, "eval", "lib", "runner.mjs")))).runWorker : worker;
    const golden = build ? { home: path.join(build.directory, "golden-home") } : await makeGoldenHome(parent);
    for (const [variant, mode, expected] of [["original", "none", false], ["reference", "observed", true], ["incomplete", "before", false]]) {
      for (let repeat = 1; repeat <= 2; repeat += 1) {
        if (signal?.aborted) throw new Error("可靠性校准已中止");
        const label = `${variant}-${repeat}`;
        const evidenceDir = path.join(privateRuns, label);
        const trialRoot = path.join(parent, label);
        await mkdir(evidenceDir, { mode: 0o700 });
        await mkdir(trialRoot, { mode: 0o700 });
        await initEvidence(evidenceDir);
        const trial = await createTrial(trialRoot, golden.home, null, { runtimePython: prepared.python });
        const record = await runCancelShell(runWorker, { trial, task, python: prepared.python, runtimeRoot, evidenceDir, signal,
          sessionBinding: build?.identity.sessionBinding }, mode, true);
        const observation = await observeCancelShell(trial, record);
        const actual = scoreCancelShell(observation);
        const expectedState = mode === "none" ? "succeeded" : "canceled";
        const passed = actual === expected && observation.terminal === expectedState && observation.cleanShutdown && !record.failureCode;
        await new Evidence(evidenceDir, redact).json("checks.json", { record, observation, actual, expected, passed });
        await removeModelFiles(trial.data);
        await rm(trialRoot, { recursive: true, force: true });
        runs.push({ variant, repeat, passed, observation });
        console.log(`${task.config.taskId} ${label} ${passed ? "通过校准" : "未通过校准"}`);
      }
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
  const status = runs.length === 6 && runs.every(run => run.passed) ? "passed" : "invalid_setup";
  await publicEvidence.json("calibration.json", { schemaVersion: 1, taskId: task.config.taskId, taskVersion: task.config.taskVersion,
    graderId: task.config.graderId, revision, at: new Date().toISOString(), status, runs });
  if (status !== "passed") throw new Error(`任务未通过校准（${task.config.taskId}）`);
}
