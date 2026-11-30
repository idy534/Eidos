import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { repairVerifiedRegressions } from "../importers/materials.mjs";
import { batchTrials, trialGradeDirectory } from "../lib/batch.mjs";
import { redactor } from "../lib/evidence.mjs";
import { requireSealedFormalAttempts } from "../lib/formal.mjs";
import { judgeAttempt, renderJudgePrompt, scoreRubric, verifiedVote } from "../lib/judge.mjs";
import { estimateUsage } from "../lib/plan.mjs";
import { scoreCancelShell } from "../lib/reliability.mjs";
import { report } from "../lib/report.mjs";
import { runBatch } from "../lib/runner.mjs";
import { readJson, writeJson } from "../lib/system.mjs";

test("legacy evidence and numbered public/private trial folders are separate", () => {
  assert.deepEqual(batchTrials({ taskIds: ["one"] }).map(trial => trial.label), ["one"]);
  const slots = batchTrials({ taskIds: ["one", "two"], repeat: 3 });
  assert.deepEqual(slots.map(trial => trial.label), [
    "one/trial-01", "one/trial-02", "one/trial-03", "two/trial-01", "two/trial-02", "two/trial-03",
  ]);
  assert.equal(trialGradeDirectory({ privateRoot: "/private/example" }, "batch", slots[1], "grade-01"),
    "/private/example/one/grades/batch/trial-02/grade-01");
});

test("plan estimates scale with task counts and leave local reliability outside provider totals", () => {
  const task = { taskId: "one", kind: "code_change", source: "eidos_history", budget: { agentSeconds: 150, maxModelCalls: 25 } };
  const models = { modelCalls: 20, modelTokens: { input_tokens: { tokens: 1000 }, output_tokens: { tokens: 100 } } };
  const samples = [{ task, seconds: 100, metrics: models }];
  const tasks = [{ config: task }, { config: { ...task, taskId: "two", kind: "qa" }, judgeCriteria: 4 },
    { config: { ...task, taskId: "three", kind: "reliability" } }];
  const estimate = estimateUsage(tasks, 4, samples);
  assert.equal(estimate.inputTokens, 10000);
  assert.equal(estimate.modelCalls, 200);
  assert.equal(estimate.judgeCalls, 80);
  assert.equal(estimate.judgeMaxCalls, 112);
  assert.equal(estimate.rows[2].modelCallLimit, 0);
  assert.equal(estimateUsage([tasks[0]], 1, []).inputTokens, null);
});

test("clipped upstream regression IDs expand to an entire parametrized test", () => {
  const raw = ["test_config.py::test_param[hello", "test_config.py::test_param[other]", "test_config.py::test_plain"];
  assert.throws(() => repairVerifiedRegressions(raw));
  const resolved = repairVerifiedRegressions(raw.map(value => "tests/" + value));
  assert.deepEqual(resolved.tests, ["tests/test_config.py::test_param", "tests/test_config.py::test_plain"]);
  assert.equal(resolved.repairs[0].upstream, "tests/test_config.py::test_param[hello");
});

test("judge applies polarity only after the majority and rejects invented quotes", async () => {
  const criteria = [{ id: "pos", positive: true, title: "Finds X" }, { id: "neg", positive: false, title: "Claims Y" }];
  const config = { votesPerCriterion: 5, maxAttemptsPerCriterion: 7 };
  const answer = "The answer finds X.";
  assert.equal(verifiedVote('{"reason":"x","evidence":["Y appeared"],"verdict":"YES"}', answer, criteria[0]), null);
  const evaluate = send => scoreRubric({ criteria, answer, config, send });
  const result = await evaluate(async (item, attempt) => ({
    vote: JSON.stringify({ reason: "checked", evidence: [item.title], verdict: (attempt < 3) === item.positive ? "YES" : "NO" }),
  }));
  assert.equal(result.outcome, true);
  assert.equal(result.calls, 10);
  const incomplete = await evaluate(async () => ({ vote: null }));
  assert.equal(incomplete.outcome, null);
  assert.equal(incomplete.calls, 14);
  await assert.rejects(evaluate(async () => ({ error: "RateLimitError" })), /RateLimitError/);
});

test("QA grading skips an interrupted run with only tool commentary and keeps final or uncertain answers eligible", async t => {
  const root = await mkdtemp("/private/tmp/eidos-qa-answer-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = { runs: root, privateRoot: path.join(root, "private") };
  const task = { config: { taskId: "qa-control", fixture: { baseCommit: "base" }, canary: "probe" } };
  const material = path.join(roots.privateRoot, task.config.taskId);
  await mkdir(material, { recursive: true });
  await writeJson(path.join(material, "rubric.json"), { baseCommit: "base", canary: "probe",
    criteria: [{ id: "goal", title: "Explains the goal", positive: true }] });
  await writeFile(path.join(root, "answer.md"), "I will inspect the source next.\n");
  const evaluate = status => judgeAttempt({ roots, task, attemptDir: root, attempt: { runtime: { run: { status } } }, allowed: false });
  assert.equal((await evaluate("canceled")).skipped, "judge_not_confirmed");
  const commentary = { status: "completed", phase: "commentary", tool_call_count: 1 };
  const trajectory = path.join(root, "trajectory.json");
  await writeJson(trajectory, { modelAttempts: [commentary, { status: "failed" }] });
  assert.deepEqual(await evaluate("failed"), { outcome: false, checks: [], calls: 0, skipped: "qa_no_final_answer" });
  assert.equal((await evaluate("succeeded")).skipped, "judge_not_confirmed");
  for (const phase of ["final_answer", "unknown"]) {
    await writeJson(trajectory, { modelAttempts: [commentary, { status: "completed", phase, tool_call_count: 0 }] });
    assert.equal((await evaluate("canceled")).skipped, "judge_not_confirmed");
  }
});

test("Atlas prompt renders the criterion as a JSON string and preserves braces from the answer", () => {
  const input = renderJudgePrompt('{problem_statement}\n{answer_date}\n{model_answer}\n{{"rubric_statement": {title}}}',
    "Task", "Output {{x}} and {title}", "2026-11-29", { title: 'Uses "X".' });
  const lines = input.split("\n");
  assert.deepEqual(lines.slice(0, 3), ["Task", "2026-11-29", "Output {{x}} and {title}"]);
  assert.deepEqual(JSON.parse(lines[3]), { rubric_statement: 'Uses "X".' });
});

test("rubric calibration resumes completed votes and counts an interrupted request against the limit", async () => {
  const criteria = [{ id: "one", positive: true, title: "Finds X" }];
  const config = { votesPerCriterion: 3, maxAttemptsPerCriterion: 4 };
  const answer = "Finds X";
  const vote = JSON.stringify({ reason: "stated", evidence: [answer], verdict: "YES" });
  let requests = [];
  const progress = { read: () => structuredClone(requests), write: (_index, _id, log) => { requests = structuredClone(log); } };
  const sent = [];
  const evaluate = send => scoreRubric({ criteria, answer, config, send, progress });
  await assert.rejects(evaluate(async (_criterion, attempt) => {
    if (attempt === 1) throw new Error("interrupted");
    return { vote };
  }), /interrupted/);
  const result = await evaluate(async (_criterion, attempt) => { sent.push(attempt); return { vote }; });
  assert.deepEqual(sent, [2, 3]);
  assert.equal(result.calls, 4);
  assert.equal(result.outcome, true);
  assert.equal(result.checks[0].requestLog[1].error, "judge_request_interrupted");
});

test("scenario requires observed launch and cancellation, child exit and no late write", () => {
  const observation = { started: true, cancelObserved: true, childExited: true, lateWrite: false, terminal: "canceled", cleanShutdown: true };
  assert.equal(scoreCancelShell(observation), true);
  assert.equal(scoreCancelShell({ ...observation, started: false }), false);
  assert.equal(scoreCancelShell({ ...observation, childExited: false }), false);
  assert.equal(scoreCancelShell({ ...observation, lateWrite: true }), false);
});

test("a later formal trial blocks on readable prior evidence or an interrupted workspace", async t => {
  const runs = await mkdtemp("/private/tmp/eidos-formal-handoff-");
  const dir = path.join(runs, "batches", "formal-run");
  const attempt = path.join(dir, "one", "trial-01");
  t.after(async () => {
    await chmod(attempt, 0o700).catch(() => {});
    await rm(runs, { recursive: true, force: true });
  });
  const roots = { runs, formal: { identity: { maintainerUid: process.getuid() } } };
  await mkdir(attempt, { mode: 0o700, recursive: true });
  await writeJson(path.join(dir, "manifest.json"), { lane: "F", batch: "formal-run", taskIds: ["one"], repeat: 2 });
  await assert.rejects(requireSealedFormalAttempts(roots), /移交/);
  await chmod(attempt, 0o000);
  await requireSealedFormalAttempts(roots);
  await mkdir(path.join(runs, "trials", "formal-run", "one", "trial-01"), { recursive: true });
  await assert.rejects(requireSealedFormalAttempts(roots), /中断尝试的工作区/);
});

test("two fake trials keep separate evidence, resume without replacement, and report the actual count", { timeout: 60_000 }, async t => {
  const root = await mkdtemp("/private/tmp/eidos-repeat-test-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = { runs: path.join(root, "runs"), privateRoot: path.join(root, "private") };
  const key = "synthetic-repeat-test";
  const redact = await redactor(key);
  const batch = "two-attempts";
  const options = { roots, batch, taskIds: ["eidos-revoked-snapshots"], redact, apiKey: key, fake: "1", repeat: 2 };
  await runBatch(options);
  const base = path.join(roots.runs, "batches", batch, options.taskIds[0]);
  const [first, second] = await Promise.all(["trial-01", "trial-02"].map(trial => readJson(path.join(base, trial, "manifest.json"))));
  assert.notEqual(first.trialId, second.trialId);
  await runBatch(options);
  assert.deepEqual(await readJson(path.join(base, "trial-01", "manifest.json")), first);
  const result = await report({ roots, batch, redact, keyAvailable: true });
  const markdown = await readFile(result.output, "utf8");
  assert.match(markdown, /有 1 题，计划 2 次尝试/);
  assert.match(markdown, /trial-02/);
  assert.ok(!markdown.includes("30 次"));
});
