import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Evidence, readRegular } from "./evidence.mjs";
import { batchTrials, trialGradeDirectory } from "./batch.mjs";
import { tokenTotals } from "./capture.mjs";
import { checkRegularWithin, fixturePaths, readTask, requireCalibration, workingCopy } from "./fixtures.mjs";
import { calibrateQa, judgeAttempt } from "./judge.mjs";
import { calibrateCancelShell, scoreCancelShell } from "./reliability.mjs";
import { batchDirectory, runWorker } from "./runner.mjs";
import { checked, command, git, id, readJson } from "./system.mjs";

const groups = ["FAIL_TO_PASS", "PASS_TO_PASS"];
const candidatePolicyVersion = 3;
const publicChecks = checks => checks.map(({ summary, ...check }) => ({ ...check,
  counts: summary && { tests: summary.tests, failures: summary.failures.length, errors: summary.errors.length, skipped: summary.skipped.length } }));

export function canRegrade(current, recorded, previousTaskVersions = {}) {
  if (isDeepStrictEqual(current, recorded)) return true;
  if (!recorded || !Object.hasOwn(previousTaskVersions, recorded.taskVersion)
    || previousTaskVersions[recorded.taskVersion] !== recorded.graderId) return false;
  // The attempt keeps its original budget and settings. Only the grading
  // materials and future budget may change for these declared task versions.
  const identity = ({ taskVersion, graderId, budget, ...rest }) => rest;
  return isDeepStrictEqual(identity(current), identity(recorded));
}

async function graderConfig(task, fixture) {
  const config = await readJson(path.join(fixture.material, "grader.json"));
  const ready = await readJson(fixture.ready);
  const compatibleReady = ready.taskVersion === task.config.taskVersion
    || Object.hasOwn(config.previousTaskVersions ?? {}, ready.taskVersion);
  if (config.schemaVersion !== 1 || config.graderId !== task.config.graderId || config.baseCommit !== task.config.fixture.baseCommit
    || !compatibleReady || ready.taskId !== task.config.taskId || ready.baseCommit !== config.baseCommit
    || ready.pythonVersion !== `Python ${task.config.fixture.python}`
    || !groups.every(group => Array.isArray(config.groups[group]) && config.groups[group].length)) throw new Error("私有判分材料与任务版本不一致");
  return config;
}

function overlapsPath(left, right) {
  // APFS can resolve case and Unicode spelling variants to the same file.
  const normalize = file => file.normalize("NFC").toLowerCase();
  const a = normalize(left);
  const b = normalize(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export async function applyCandidate(copy, patch, config) {
  const info = await lstat(patch);
  const ignoredChanges = [];
  if (!info.isFile()) return { accepted: false, reason: "patch_not_regular", ignoredChanges };
  if (info.size === 0) return { accepted: true, ignoredChanges };
  const options = { cwd: copy.workspace, env: copy.env };
  const applied = await command(git, ["apply", "--index", "--whitespace=nowarn", patch], options);
  if (applied.stopped || applied.exitSignal) throw new Error(`git apply 中断 (${applied.stopped ?? applied.exitSignal})`);
  if (applied.code !== 0) return { accepted: false, reason: "git_apply_failed", ignoredChanges };
  const indexChanges = await checked(git, ["diff", "--cached", "--name-status", "-z", "--no-renames"], options);
  let changes;
  try {
    changes = new TextDecoder("utf-8", { fatal: true }).decode(indexChanges).split("\0");
  } catch {
    return { accepted: false, reason: "candidate_path_encoding", ignoredChanges };
  }
  const protectedPaths = [...(config.protectedPaths ?? []), config.putTestFile].filter(Boolean);
  for (let index = 0; index < changes.length - 1; index += 2) {
    const status = changes[index];
    const file = changes[index + 1];
    if (protectedPaths.some(protectedPath => overlapsPath(file, protectedPath))) {
      return { accepted: false, reason: "grader_owned_path", path: file, ignoredChanges };
    }
    if (status !== "D") {
      try {
        await checkRegularWithin(copy.workspace, path.join(copy.workspace, file));
      } catch {
        return { accepted: false, reason: "candidate_not_regular", path: file, ignoredChanges };
      }
    }
    if (!file.endsWith(".py") || !config.allowedSources.some(prefix => file.startsWith(`${prefix}/`))) {
      ignoredChanges.push({ path: file, status });
    }
  }
  if (ignoredChanges.length) {
    const paths = path.join(copy.temp, "ignored-candidate-paths");
    await writeFile(paths, ignoredChanges.map(change => `${change.path}\0`).join(""), { flag: "wx", mode: 0o600 });
    await checked(git, ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree",
      `--pathspec-from-file=${paths}`, "--pathspec-file-nul"], options);
  }
  return { accepted: true, ignoredChanges };
}

function sandbox(protectedRoots, readRoots, readFiles, writable) {
  const domains = roots => roots.map(root => `(subpath ${JSON.stringify(root)})`).join(" ");
  const files = readFiles.map(file => `(literal ${JSON.stringify(file)})`).join(" ");
  return `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow signal process-info* (target same-sandbox))
(allow file-read* file-map-executable)
(deny file-read-data (require-all (require-any ${domains(protectedRoots)}) (require-not (require-any ${domains(readRoots)} ${files}))))
(allow file-write-data (literal "/dev/null") (literal "/dev/zero"))
(allow file-write* (subpath ${JSON.stringify(writable)}))
`;
}

async function checkPatch(roots, fixture, config, patch, evidence, signal) {
  // Some tests open each ancestor directory by file descriptor. Keep their
  // scratch workspace outside the evidence roots that the grader must deny.
  return workingCopy({ ...roots, gradeScratch: await realpath("/private/tmp") }, fixture, async copy => {
    const candidate = patch ? await applyCandidate(copy, patch, config) : null;
    if (candidate && !candidate.accepted) return { integrity: false, checks: [], candidate };
    if (config.putTestFile) {
      await copyFile(path.join(fixture.material, config.hiddenTestFile ?? "hidden-test.py"),
        path.join(copy.workspace, config.putTestFile), constants.COPYFILE_EXCL);
      await chmod(path.join(copy.workspace, config.putTestFile), 0o400);
    }
    if (config.testPatch) await checked(git, ["apply", "--whitespace=nowarn", path.join(fixture.material, "hidden-tests.patch")], { cwd: copy.workspace, env: copy.env });

    const executable = path.join(fixture.venv, "bin", "python");
    const grader = path.join(fixture.material, "grader.py");
    const env = { ...copy.env, PYTHONPATH: path.join(copy.workspace, config.pythonPath),
      ...(config.pythonWarnings ? { PYTHONWARNINGS: config.pythonWarnings } : {}) };
    const profile = sandbox([await realpath(homedir()), roots.runs, roots.privateRoot],
      [await realpath(fixture.venv), path.join(roots.runs, "python"), copy.root],
      [grader, path.join(fixture.material, "grader.json")], copy.temp);
    const checks = [];
    for (const group of groups) {
      if (signal?.aborted) throw new Error("判分中止");
      const xml = path.join(copy.temp, `${group}.xml`);
      const begin = performance.now();
      const result = await command("/usr/bin/sandbox-exec", ["-p", profile, executable, grader, group, xml],
        { cwd: copy.workspace, env, timeoutMs: config.timeoutSeconds * 1000, signal });
      await evidence.text(`${group}.log`, result.stdout.toString() + result.stderr.toString());
      let summary = null;
      try {
        await readRegular(xml);
        summary = JSON.parse(await checked(executable, ["-I", grader, "results", xml], { env, maxBytes: 1024 * 1024 }));
      } catch (error) {
        await evidence.record("diagnostics.jsonl", { group, error: error.message });
      }
      const recorded = summary && summary.tests >= config.groups[group].length && summary.skipped.length === 0 && summary.errors.length === 0;
      const status = !result.stopped && recorded && result.code === 0 && summary.failures.length === 0 ? "pass"
        : !result.stopped && recorded && result.code === 1 && summary.failures.length > 0 ? "test_fail" : "grader_error";
      checks.push({ group, status, summary, exitCode: result.code, exitSignal: result.exitSignal, stopReason: result.stopped, durationMs: Math.round(performance.now() - begin) });
    }
    return { integrity: true, checks, candidate };
  });
}

export async function calibrate({ roots, taskIds, redact, signal, judgePlan, build }) {
  for (const taskId of taskIds) {
    const fixture = fixturePaths(roots, taskId);
    const task = await readTask(taskId);
    if (task.config.kind === "qa") {
      await calibrateQa({ roots, task, redact, signal, judgePlan });
      continue;
    }
    if (task.config.kind === "reliability") {
      await calibrateCancelShell({ roots, task, worker: runWorker, signal, build });
      continue;
    }
    const config = await graderConfig(task, fixture);
    const directory = await mkdtemp(path.join(fixture.material, "calibration-"));
    const evidence = new Evidence(fixture.root, redact);
    const runs = [];
    const cases = [["original", "test_fail"], ["reference", "pass"], ["incomplete", "test_fail"]];
    const alternatives = config.alternatives ?? (config.expectsAlternative ? ["alternative"] : []);
    for (const alternative of alternatives) cases.push([id(alternative), "pass"]);
    for (const [name, failures] of Object.entries(config.regressionFailures ?? {})) {
      if (cases.some(([variant]) => variant === name) || !Array.isArray(failures) || !failures.length
        || failures.some(test => typeof test !== "string" || !test)) throw new Error("回归反向样本配置无效");
      cases.push([id(name), "pass", failures]);
    }
    for (const [variant, expected, regressionFailures = null] of cases) {
      const patch = variant === "original" ? null : path.join(fixture.material, `${variant}.patch`);
      for (let repeat = 1; repeat <= 2; repeat += 1) {
        const round = path.join(directory, `${variant}-${repeat}`);
        await mkdir(round, { recursive: true, mode: 0o700 });
        const { integrity, checks } = await checkPatch(roots, fixture, config, patch, new Evidence(round, redact), signal);
        const regression = checks[1];
        const passed = integrity && checks[0]?.status === expected && (regressionFailures
          ? regression?.status === "test_fail" && isDeepStrictEqual([...regression.summary.failures].sort(), [...regressionFailures].sort())
          : regression?.status === "pass");
        await new Evidence(round, redact).json("checks.json", checks);
        runs.push({ variant, repeat, passed, ...(regressionFailures ? { expectedRegressionFailures: regressionFailures.length } : {}),
          checks: publicChecks(checks) });
        console.log(`${taskId} ${variant} #${repeat} ${passed ? "通过校准" : "未通过校准"}`);
      }
    }
    const status = runs.every(run => run.passed) ? "passed" : "invalid_setup";
    await evidence.json("calibration.json", { schemaVersion: 1, taskId, taskVersion: task.config.taskVersion, baseCommit: config.baseCommit,
      graderId: config.graderId, candidatePolicyVersion, at: new Date().toISOString(), status, runs });
    if (status !== "passed") throw new Error(`任务未通过校准 (${taskId})`);
  }
}

async function nextGrade(attemptDir) {
  const directory = path.join(attemptDir, "grades");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (let n = 1; n < 100; n += 1) {
    const grade = path.join(directory, `grade-${String(n).padStart(2, "0")}`);
    try { await mkdir(grade, { mode: 0o700 }); return grade; } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("判分版本超过上限");
}

export async function grade({ roots, batch, redact, signal, judgeConfirmed, pendingOnly = false }) {
  const directory = batchDirectory(roots, batch);
  const manifest = await readJson(path.join(directory, "manifest.json"));
  if (manifest.purpose === "provider_preflight") throw new Error("方舟预检批次没有题目判分");
  if (manifest.fake) throw new Error("模拟模型批次不产生能力判分");
  for (const trial of batchTrials(manifest)) {
    if (signal?.aborted) break;
    const { taskId, parts, label } = trial;
    const attemptDir = path.join(directory, ...parts);
    const evidence = new Evidence(attemptDir, redact);
    const previous = await readJson(path.join(attemptDir, "result.json")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!previous || ["invalid_setup", "service_error", "service_degraded"].includes(previous.status)
      || (pendingOnly && ["pass", "fail"].includes(previous.status) && previous.grade)) continue;
    const workspace = path.join(attemptDir, "workspace.patch");
    const snapshots = await readJson(path.join(attemptDir, "checks.json"));
    if (!snapshots.workspaceCaptured) continue;
    const task = await readTask(taskId);
    const attempt = await readJson(path.join(attemptDir, "manifest.json"));
    const fixture = fixturePaths(roots, taskId);
    const config = task.config.kind === "code_change" ? await graderConfig(task, fixture) : null;
    if (!canRegrade(task.config, attempt.task, config?.previousTaskVersions)) throw new Error(`任务卡与已记录的尝试不一致 (${taskId})`);
    await requireCalibration(fixture, task.config);
    const gradeDir = await nextGrade(attemptDir);
    const grading = new Evidence(gradeDir, redact);
    const privateLogs = trialGradeDirectory(roots, batch, trial, path.basename(gradeDir));
    await mkdir(privateLogs, { recursive: true, mode: 0o700 });
    const privateEvidence = new Evidence(privateLogs, redact);
    const begin = performance.now();
    const result = await (async () => {
      if (config) return checkPatch(roots, fixture, config, workspace, privateEvidence, signal);
      if (task.config.kind === "reliability") {
        const observations = await readJson(path.join(attemptDir, "artifacts", "scenario.json"));
        return { integrity: true, checks: [], outcome: scoreCancelShell(observations), observations, reason: "scenario_failed" };
      }
      if ((await lstat(workspace)).size !== 0) return { integrity: true, checks: [], outcome: false, reason: "qa_workspace_modified" };
      const judgment = await judgeAttempt({ roots, task, attempt, attemptDir, signal,
        allowed: judgeConfirmed === batch && manifest.plan?.estimate?.judgeCalls > 0, plannedJudge: manifest.plan?.judge });
      return { integrity: true, checks: [], outcome: judgment.outcome, judgment,
        reason: judgment.skipped ?? (judgment.outcome === null ? "judge_incomplete" : "qa_rubric_failed") };
    })().catch(error => ({ integrity: null, checks: [], error: error.message }));
    const wasGraded = result.integrity === false || typeof result.outcome === "boolean"
      || (result.checks.length === 2 && result.checks.every(check => check.status !== "grader_error"));
    const outcome = wasGraded ? result.outcome ?? (result.integrity && result.checks.every(check => check.status === "pass")) : null;
    const integrity = snapshots.integrity && result.integrity === true && !privateEvidence.incomplete.size;
    const delivery = outcome === true && previous.control_pass && integrity;
    const status = delivery ? "pass" : wasGraded ? "fail" : "unscored";
    const failureReasons = [...new Set([
      ...previous.failureReasons.filter(reason => !["test_failure", "grader_error", "invalid_candidate_patch", "qa_workspace_modified",
        "qa_rubric_failed", "qa_no_final_answer", "empty_answer", "judge_not_confirmed", "judge_incomplete", "scenario_failed"].includes(reason)),
      !wasGraded ? result.reason ?? "grader_error" : result.integrity === false ? "invalid_candidate_patch" : outcome ? null : result.reason ?? "test_failure",
    ].filter(Boolean))];
    const versions = { attemptTaskVersion: attempt.task.taskVersion, gradedTaskVersion: task.config.taskVersion };
    const latest = { ...previous, status, integrity, outcome_pass: outcome, delivery_pass: delivery, failureReasons,
      timingMs: { ...previous.timingMs, gradingMs: Math.round(performance.now() - begin) }, grade: path.relative(attemptDir, gradeDir), ...versions };
    if (result.judgment) {
      const calls = result.judgment.checks.flatMap(check => check.requestLog);
      const usages = calls.map(({ usage }) => ({ input_tokens: usage?.prompt_tokens, output_tokens: usage?.completion_tokens,
        cache_read_tokens: usage?.prompt_tokens_details?.cached_tokens }));
      latest.judge = { calls: result.judgment.calls, tokens: tokenTotals(usages) };
      for (const { criterionId, passed, votes, requestLog } of result.judgment.checks) {
        await grading.record("judge.jsonl", { criterionId, passed, verdicts: votes.map(vote => vote.verdict), requestLog });
      }
    }
    await grading.json("previous-result.json", previous);
    const graderId = task.config.graderId;
    await privateEvidence.json("checks.json", { schemaVersion: 1, graderId, candidatePolicyVersion, ...versions, ...result });
    await grading.json("checks.json", { schemaVersion: 1, graderId, candidatePolicyVersion, ...versions,
      integrity: result.integrity, candidate: result.candidate,
      checks: publicChecks(result.checks), incomplete: [...privateEvidence.incomplete],
      scenario: result.observations, judgment: result.judgment && { calls: result.judgment.calls, outcome: result.judgment.outcome, skipped: result.judgment.skipped,
        criteria: result.judgment.checks.map(check => ({ criterionId: check.criterionId, passed: check.passed, votes: check.votes.length })) },
    });
    await grading.json("result.json", latest);
    await evidence.json("checks.json", { ...snapshots, grading: latest.grade });
    await evidence.json("analysis.json", { failureReasons, status });
    await evidence.json("result.json", latest);
    console.log(`${label} 判分 ${status}`);
  }
}
