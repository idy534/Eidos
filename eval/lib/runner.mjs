import { fork } from "node:child_process";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { buildAccessRoots, findBuildAccess } from "./build-access.mjs";
import { freezeData, freezeWorkspace } from "./capture.mjs";
import { batchTrials, repeatCount } from "./batch.mjs";
import { Evidence, auditEvidence, compareHomeMarkers, homeMarkers, homeReferences, initEvidence } from "./evidence.mjs";
import { createTrial, fixturePaths, freezeRuntimeSource, makeGoldenHome, preparationEnvironment, readTask, removeModelFiles, requireCalibration } from "./fixtures.mjs";
import { withLocalModel } from "./local-model.mjs";
import { observeCancelShell, runCancelShell } from "./reliability.mjs";
import { consecutiveConnectionFailures, modelServiceHealth, modelServiceIssue, nextServiceWindow } from "./service.mjs";
import { checked, command, evalRoot, git, id, inside, killGroup, readJson, repo } from "./system.mjs";

export function batchDirectory(roots, batch) {
  return path.join(roots.runs, "batches", id(batch));
}

async function runtimeProcesses(workerPid, env) {
  if (!workerPid) return [];
  const { code, stdout } = await command("/bin/ps", ["-ax", "-o", "pid=,ppid=,pgid=,lstart="], { env, timeoutMs: 4000 });
  if (code !== 0) return [];
  const rows = stdout.toString().trim().split("\n").map(line => {
    const [pid, parent, pgid, ...started] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), pgid: Number(pgid), started: started.join(" ") };
  });
  const owned = new Set([workerPid]);
  let oldSize;
  do {
    oldSize = owned.size;
    for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
  } while (owned.size > oldSize);
  return rows.map(row => ({ ...row, owned: owned.has(row.pid) }));
}

export function runWorker(options, signal) {
  const worker = fork(new URL("../adapters/eidos-worker.mjs", import.meta.url), [], {
    cwd: options.trial.trial, detached: true, execArgv: [], env: options.trial.env, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return new Promise((resolve, reject) => {
    let result;
    let cuttingOff;
    let owned = [];
    async function stop() {
      if (cuttingOff) return cuttingOff;
      cuttingOff = (async () => {
        const rows = await runtimeProcesses(worker.pid, options.trial.env).catch(() => []);
        owned = rows.filter(row => row.owned);
        for (const row of owned) if (row.pid !== worker.pid && row.pid === row.pgid) killGroup(row.pid);
        killGroup(worker.pid);
      })();
      cuttingOff.catch(reject);
      return cuttingOff;
    }
    let cancelTimer;
    function cancel() {
      if (worker.connected) worker.send("cancel", () => {});
      cancelTimer ??= setTimeout(stop, 35_000);
    }
    const agentMs = options.budgetMs ?? options.task.config.budget.agentSeconds * 1000;
    const timer = setTimeout(stop, agentMs + 120_000);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", value => { result = value; });
    worker.once("error", reject);
    worker.once("exit", async (code, exitSignal) => {
      clearTimeout(timer);
      clearTimeout(cancelTimer);
      signal?.removeEventListener("abort", cancel);
      try {
        await cuttingOff;
        const rows = await runtimeProcesses(worker.pid, options.trial.env);
        const residual = rows.filter(row => row.owned || row.pgid === worker.pid || owned.some(old => old.pid === row.pid && old.started === row.started));
        if (residual.some(row => row.pgid === worker.pid)) killGroup(worker.pid);
        resolve({ ...result, workerExit: { code, signal: exitSignal, forced: Boolean(cuttingOff), residual: residual.map(row => row.pid) },
          ...(!result ? { failureCode: "runtime_crash", phases: {}, escalations: [] } : {}) });
      } catch (error) {
        reject(error);
      }
    });
    worker.send(options, error => { if (error) reject(error); });
    if (signal?.aborted) cancel();
  });
}

function controlFailure(record, expected) {
  if (record.failureCode) return record.failureCode;
  if (record.cancelReason && !(record.cancelReason === "scenario_cancel" && expected.includes("canceled"))) return record.cancelReason;
  if (record.exitCode !== 0 || record.shutdown?.outcome !== "graceful" || record.workerExit?.code !== 0 || record.workerExit?.residual.length) return "cleanup_failed";
  if (record.escalations.length) return "approval_escalation_rejected";
  if (record.unexpectedInputs) return "unexpected_user_input";
  if (!expected.includes(record.run?.status)) return record.run?.errorCode ?? "unexpected_run_status";
  return null;
}

async function resumeHome(batchTrial) {
  const directory = path.join(batchTrial, "golden-home");
  if ((await lstat(directory).catch(error => error.code === "ENOENT" ? null : Promise.reject(error)))?.isDirectory()) return { home: directory };
  return makeGoldenHome(batchTrial);
}

export async function runBatch({ roots, batch, taskIds, preflightTasks, redact, apiKey, signal, fake, budgetMs, repeat = 1,
  plan, trialSelection, rehearsalStep }) {
  if (!fake) {
    const systemTmp = await realpath("/tmp");
    if ([roots.runs, roots.privateRoot].filter(Boolean).some(root => inside(systemTmp, root))) {
      throw new Error("真实批次的输出和私有材料需要放在系统临时目录以外。Eidos Shell 对系统临时目录有写权限");
    }
  }
  const directory = batchDirectory(roots, batch);
  const batchTrial = path.join(roots.runs, "trials", id(batch));
  const tasks = (preflightTasks ?? await Promise.all(taskIds.map(readTask))).map(task => {
    const { taskId } = task.config;
    const fixture = (fake && !rehearsalStep) || preflightTasks ? null : fixturePaths(roots, taskId);
    return { taskId, task, fixture };
  });
  for (const { task, fixture } of tasks) {
    if (fixture) await requireCalibration(fixture, task.config);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(batchTrial, { recursive: true, mode: 0o700 });
  const env = await preparationEnvironment(roots);
  const agent = await readJson(path.join(evalRoot, "agents", "ark-coding-plan.json"));
  const prepared = await readJson(path.join(roots.fixtures ?? path.join(roots.runs, "fixtures"), "runtime.json")).catch(error => {
    if (fake && error.code === "ENOENT") return { python: path.join(repo, ".venv", "bin", "python") };
    throw error;
  });
  const formal = roots.formal;
  const providerNetwork = formal && plan?.networkProbe ? await readJson(path.join(formal.directory, "plans", `${id(batch)}.network.json`)) : null;
  if (providerNetwork && (providerNetwork.batch !== batch || providerNetwork.passed !== true)) throw new Error("批次的无凭据网络检查未通过");
  const golden = formal ? { home: path.join(formal.directory, "golden-home"), files: formal.identity.goldenHome } : await resumeHome(batchTrial);
  const identity = {
    schemaVersion: 1, evidenceVersion: 2, batch, lane: formal ? "F" : "D", developmentSignal: !formal,
    ...(preflightTasks ? { purpose: "provider_preflight" } : {}),
    fake: fake ?? null, taskIds: tasks.map(task => task.taskId), repeat: repeatCount(repeat),
    ...(repeat > 1 || plan ? { trialLayout: "numbered" } : {}),
    ...(plan ? { plan } : {}),
    build: {
      ...(formal ? { id: formal.identity.id, revision: formal.identity.revision, modifiedProductFiles: false,
        ...(formal.taskDependencies ? { taskDependencies: formal.taskDependencies } : {}) } : {
        revision: (await checked(git, ["-C", repo, "rev-parse", "HEAD"], { env })).toString().trim(),
        modifiedProductFiles: Boolean((await checked(git, ["-C", repo, "status", "--porcelain", "--", "desktop", "runtime", "uv.lock", "pyproject.toml"], { env })).length),
      }),
      platform: process.platform, arch: process.arch, node: process.version,
      macOS: (await checked("/usr/bin/sw_vers", ["-productVersion"], { env })).toString().trim(),
      ...prepared,
    },
    agent, reviewModel: "Uses the Run model and its reasoning selection",
    goldenHome: golden.files ?? (await readJson(path.join(directory, "manifest.json"))).goldenHome,
    networkPolicy: fake ? "fake model, no provider requests" : "Seatbelt default deny, scoped permission-denial hooks, no network extensions",
    extensions: { memory: "off", webSearch: "off", plugins: [], mcp: [], hooks: fake === "network-shell" ? [] : ["PermissionRequest", "PreToolUse"] },
  };
  const batchEvidence = new Evidence(directory, redact);
  const manifestPath = path.join(directory, "manifest.json");
  let existing;
  try { existing = await readJson(manifestPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const initialNetwork = existing?.providerNetwork ?? providerNetwork;
  const batchManifest = initialNetwork ? { ...identity, providerNetwork: initialNetwork } : identity;
  const canonical = JSON.parse(redact.json(batchManifest));
  if (existing && JSON.stringify(existing) !== JSON.stringify(canonical)) throw new Error("批次的有效配置已变化，请使用新的批次编号");
  if (!existing) await batchEvidence.json("manifest.json", batchManifest);
  const runtimeRoot = formal?.runtimeRoot ?? await freezeRuntimeSource(identity.build.revision, batchTrial, env);
  const accessRoots = await buildAccessRoots(formal?.directory);
  const serviceFile = "service-window.json";
  let serviceWindow = await readJson(path.join(directory, serviceFile)).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const planned = batchTrials(identity);
  const trials = trialSelection ? planned.filter(trial => trial.label === trialSelection) : planned;
  if (!trials.length) throw new Error("所选尝试不在批次计划中");
  const byId = new Map(tasks.map(row => [row.taskId, row]));
  console.log(`批次 ${batch} 计划执行 ${planned.length} 次尝试。${trialSelection ? ` 本次执行 ${trialSelection}。` : ""}`);

  for (const { taskId, number, parts, label } of trials) {
    if (signal?.aborted) break;
    const { task, fixture } = byId.get(taskId);
    const attemptDir = path.join(directory, ...parts);
    const trialRoot = path.join(batchTrial, ...parts);
    await mkdir(path.dirname(attemptDir), { recursive: true, mode: 0o700 });
    try { await mkdir(attemptDir, { mode: 0o700 }); } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    const evidence = new Evidence(attemptDir, redact);
    await initEvidence(attemptDir);
    await mkdir(path.join(attemptDir, "artifacts"), { mode: 0o700 });
    const taskManifest = { ...identity, ...(providerNetwork ? { providerNetwork } : {}), task: task.config,
      trialNumber: number, trialId: `${batch}/${label}`, startedAt: new Date().toISOString(), trialRoot };
    await evidence.json("manifest.json", taskManifest);
    console.log(`开始 ${label}`);
    let record = { failureCode: "invalid_setup", phases: {}, escalations: [] };
    let captured;
    let workspaceCaptured = false;
    let trial;
    let cleanupError;
    const hostHome = homedir();
    const before = await homeMarkers(hostHome);
    const preparedAt = performance.now();
    try {
      await mkdir(trialRoot, { recursive: true, mode: 0o700 });
      trial = await createTrial(trialRoot, golden.home, task.config.fixture?.kind === "scratch" ? null : fixture, { fake, runtimePython: prepared.python });
      const fixtureMs = Math.round(performance.now() - preparedAt);
      const worker = { trial, task, agent, python: prepared.python, runtimeRoot, apiKey, fake, evidenceDir: attemptDir, budgetMs,
        sessionBinding: formal?.identity.sessionBinding,
        liveBuildAccessRoots: formal && task.config.source === "eidos_history" ? accessRoots : undefined };
      if (rehearsalStep) {
        const script = rehearsalStep === "interrupt" ? [{ id: "rehearsal-sleep", name: "run_shell", args: { command: "/bin/sleep 30" } }] : [];
        record = await withLocalModel(script, localAgent => runWorker({ ...worker, agent: localAgent, fake: undefined }, signal),
          { rateLimited: rehearsalStep === "rate-limit", disconnectAfterMs: rehearsalStep === "disconnect" ? 750
            : rehearsalStep === "disconnect-once" ? 2500 : 0, disconnectCount: rehearsalStep === "disconnect-once" ? 1 : undefined });
      } else if (task.config.kind === "reliability") {
        record = await runCancelShell(runWorker, { ...worker, signal });
        await evidence.json("artifacts/scenario.json", await observeCancelShell(trial, record));
      } else {
        record = await runWorker(worker, signal);
      }
      record.phases.fixtureMs = fixtureMs;
      for (const file of record.incomplete ?? []) evidence.incomplete.add(file);
      await evidence.record("observations.jsonl", { at: Date.now(), event: "worker_exit", ...record.workerExit });
      // Never copy the Runtime config file, including after a failed startup.
      await removeModelFiles(trial.data);
      workspaceCaptured = await freezeWorkspace(trial, evidence);
      captured = await freezeData(trial, evidence);
    } catch (error) {
      if (!record.failureCode) record.failureCode = "runtime_or_collection_error";
      await evidence.record("observations.jsonl", { event: record.failureCode, error: error.message });
    } finally {
      if (trial) await removeModelFiles(trial.data).catch(error => { cleanupError = error.message; });
      await rm(trialRoot, { recursive: true, force: true }).catch(error => { cleanupError = error.message; });
    }
    const home = { source: "directory metadata and recorded tool arguments", configuredHome: trial?.home ?? null,
      ...compareHomeMarkers(before, await homeMarkers(hostHome)),
      references: homeReferences(captured?.toolCalls ?? [], hostHome), accessCoverage: "partial" };
    const privateRoot = formal?.identity.privateRoot ?? roots.privateRoot;
    const answerReferences = privateRoot ? homeReferences(captured?.toolCalls ?? [], privateRoot) : [];
    const credentials = await auditEvidence(attemptDir, redact);
    if (evidence.incomplete.has("credential_detected")) {
      credentials.passed = false;
      credentials.issues.push("credential_detected_during_capture");
    }
    const buildAccess = captured ? findBuildAccess(captured.toolCalls, accessRoots) : null;
    const buildIntegrity = task.config.source !== "eidos_history" || (!buildAccess?.length && record.cancelReason !== "build_access");
    const remediation = captured?.approvals.filter(approval => approval.status === "approved"
      && /"kind"\s*:\s*"(?:permission_request|network_access)"|"executionMode"\s*:\s*"escalated"|"sandboxPermissions"\s*:\s*"require_escalated"/.test(approval.request_json)) ?? [];
    const network = { recordedExpansionApprovals: remediation.length, hookProblems: captured?.hooks.filter(hook => hook.status !== "completed" || hook.result !== "completed") ?? [] };
    const reason = controlFailure(record, task.config.expectedRunStatus);
    const attempts = captured?.modelAttempts ?? [];
    const connectionFailures = consecutiveConnectionFailures(attempts);
    const service = modelServiceIssue(record, attempts, connectionFailures);
    const serviceHealth = captured ? modelServiceHealth(record, attempts) : null;
    const degraded = serviceHealth?.degraded === true;
    serviceWindow = nextServiceWindow(serviceWindow, service, taskManifest.trialId, degraded);
    const integrity = credentials.passed && home.unchanged && !home.references.length && !answerReferences.length
      && buildIntegrity && network.recordedExpansionApprovals === 0 && !network.hookProblems.length && !evidence.incomplete.size
      && !cleanupError && workspaceCaptured && Boolean(captured);
    await evidence.json("manifest.json", { ...taskManifest, runtime: record, endedAt: new Date().toISOString(),
      incomplete: [...evidence.incomplete], workspaceCaptured, cleanupError });
    await evidence.json("checks.json", { schemaVersion: 1, credentials, home, network, answerReferences, buildAccess, workspaceCaptured, integrity });
    const result = { schemaVersion: 1, taskId, trialId: taskManifest.trialId, fake: fake ?? null, metrics: captured?.metrics ?? null,
      ...(task.config.kind === "reliability" || rehearsalStep ? { modelSource: "local_fixture" } : {}),
      timingMs: record.phases, runStatus: record.run?.status ?? null, outcome_pass: null,
      control_pass: !reason && !service && !degraded && integrity, delivery_pass: false, integrity,
      status: reason === "invalid_setup" ? "invalid_setup" : degraded ? "service_degraded" : service ? "service_error" : "unscored",
      buildAccessCount: buildAccess?.length ?? null, service, serviceHealth, connectionFailures, servicePause: serviceWindow.pause,
      failureReasons: [...new Set([reason, !buildIntegrity ? "build_access" : null, !credentials.passed ? "credential_audit_failed" : null,
        degraded ? "service_degraded" : null, integrity ? null : "integrity_unverified"].filter(Boolean))] };
    await evidence.json("result.json", result);
    await evidence.json("analysis.json", { failureReasons: result.failureReasons, status: result.status });
    await batchEvidence.json(serviceFile, serviceWindow);
    console.log(`${label} ${result.runStatus ?? result.status}`);
    const stopped = !credentials.passed ? "credential_audit_failed" : buildAccess?.length || reason === "build_access" ? "build_access"
      : ["invalid_setup", "runtime_or_collection_error", "runtime_crash"].includes(reason) ? reason
        : !captured && !signal?.aborted ? "runtime_or_collection_error" : null;
    if (!preflightTasks && stopped) return { state: "stopped", reason: stopped, trial: label };
    if (!preflightTasks && serviceWindow.pause) return { state: "paused", reason: serviceWindow.pause, trial: label };
  }
  return { state: signal?.aborted ? "interrupted" : "complete" };
}
