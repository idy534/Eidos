import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { batchTrials } from "../lib/batch.mjs";
import { findBuildAccess, psIncludesEnvironment, sharedBuildsRoot } from "../lib/build-access.mjs";
import { pairResults, pairedInterval } from "../lib/compare.mjs";
import { Evidence, initEvidence, redactor } from "../lib/evidence.mjs";
import { createTrial, fixturePaths, freezeRuntimeSource, makeGoldenHome, preparationEnvironment, readTask } from "../lib/fixtures.mjs";
import { withBatchAwake, withSudoLease } from "../lib/formal-batch.mjs";
import { withLocalModel } from "../lib/local-model.mjs";
import { checkNetworkStartup, possibleFakeIP, withNetworkProbes } from "../lib/network-probe.mjs";
import { report } from "../lib/report.mjs";
import { runBatch, runWorker } from "../lib/runner.mjs";
import { consecutiveConnectionFailures, modelServiceHealth, modelServiceIssue, nextServiceWindow } from "../lib/service.mjs";
import { checked, git, readJson, repo, writeJson } from "../lib/system.mjs";

test("build access counts each matching tool call once and recognizes macOS ps environment options", () => {
  const canonical = "/private/eval/frozen";
  const row = (id, tool_name, args) => ({ id, tool_name, arguments_json: JSON.stringify(args) });
  const tools = [row("file", "read_file_range", { path: canonical + "/runtime/source.py" }),
    row("list", "list_files", { filters: [{ path: sharedBuildsRoot }] }),
    row("search", "search_text", { query: "frozen workspace", path: sharedBuildsRoot + "-docs" }),
    row("shell", "run_shell", { command: "command /bin/ps -axE | cat; /bin/cat '" + sharedBuildsRoot + "/id'" }),
    row("normal", "run_shell", { command: "ps -e -o comm; printf 'describe ps e only'" })];
  const found = findBuildAccess(tools, [sharedBuildsRoot.toLowerCase(), canonical]);
  assert.deepEqual(found.map(item => item.toolCallId), ["file", "list", "shell"]);
  assert.deepEqual(new Set(found[2].reasons), new Set(["build_path", "process_environment"]));
  for (const command of ["ps e", "ps E", "ps eww", "/bin/ps auxeww", "ps -E -p 42", "sh -c 'ps eww'", "echo $(ps e)"])
    assert.equal(psIncludesEnvironment(command), true, command);
  for (const command of ["ps -e", "ps -axww -o command", "echo ps e", "ps -o e", "ps -ww"])
    assert.equal(psIncludesEnvironment(command), false, command);
});

test("batch plan preserves seeded rounds and completed trial identities on restart", () => {
  const note = { taskIds: ["a", "b", "c", "d"], repeat: 3, plan: { schedule: { order: "rounds-v1", seed: 27 } } };
  const slots = batchTrials(note);
  assert.deepEqual(slots.map(slot => slot.number), [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
  assert.equal(new Set(slots.map(slot => slot.label)).size, 12);
  assert.deepEqual(batchTrials(structuredClone(note)), slots);
  assert.notDeepEqual(batchTrials({ ...note, plan: { schedule: { order: "rounds-v1", seed: 245891 } } }), slots);
});

test("F task dependencies are outside the build while archives stay subject to build access checks", () => {
  const task = "eidos-anthropic-tool-choice";
  const root = sharedBuildsRoot + "/test-build/fixtures";
  const dependencyRoot = "/Users/Shared/eidos-eval/task-dependencies/test-build";
  const oldFixture = fixturePaths({ fixtures: root }, task);
  const fixture = fixturePaths({ fixtures: root, taskDependencies: dependencyRoot }, task);
  assert.equal(fixture.archive, oldFixture.archive);
  assert.equal(fixture.calibration, oldFixture.calibration);
  assert.equal(fixture.venv, path.join(dependencyRoot, task, "venv"));
  const call = file => ({ id: file, tool_name: "read_file", arguments_json: JSON.stringify({ path: file }) });
  assert.deepEqual(findBuildAccess([call(fixture.venv + "/lib/example.py")], [sharedBuildsRoot.toLowerCase()]), []);
  assert.equal(findBuildAccess([call(fixture.archive)], [sharedBuildsRoot.toLowerCase()]).length, 1);
});

test("service window pauses at quota or rate limit and after two consecutive transient failures", () => {
  const failed = { run: { status: "failed" } };
  const row = (code, status, diagnostic) => ({ id: "a", status: "failed", error_code: code, http_status: status, transport_diagnostic: diagnostic });
  const quota = modelServiceIssue(failed, [row("invalid_request", 400, "insufficient_quota")]);
  const rate = modelServiceIssue(failed, [row("rate_limited", 429)]);
  const provider = modelServiceIssue(failed, [row("provider_unavailable", 503)]);
  const exhausted = modelServiceIssue({ run: { status: "failed", errorCode: "MODEL_REQUEST_FAILED" } },
    [row("provider_unavailable", null), row("provider_timeout", null, "retry_window_exhausted")]);
  assert.equal(exhausted.kind, "provider_error");
  assert.equal(nextServiceWindow(null, quota, "a").pause, "quota");
  assert.equal(nextServiceWindow(null, rate, "a").pause, "rate_limit");
  const first = nextServiceWindow(null, provider, "a");
  assert.equal(first.pause, null);
  const paused = nextServiceWindow(first, exhausted, "b");
  assert.equal(paused.pause, "provider_error");
  assert.equal(nextServiceWindow(paused, provider, "c").consecutive, 1);
  assert.equal(nextServiceWindow(first, null, "b").consecutive, 0);
  assert.equal(modelServiceIssue({ run: { status: "succeeded" } }, [row("provider_unavailable", 503)]), null);
});

test("service timing clips overlapping failures and pauses on two degraded trials in the last five", () => {
  const run = { run: { startedAt: 1000 }, phases: { agentMs: 1000 } };
  const first = { status: "failed", error_code: "provider_unavailable", started_at: 950, duration_ms: 250 };
  const second = { status: "failed", error_code: "provider_timeout", started_at: 1100, duration_ms: 140 };
  const rate = { status: "failed", error_code: "rate_limited", started_at: 1950, duration_ms: 100 };
  assert.equal(modelServiceHealth(run, [first]).degraded, false);
  assert.deepEqual(modelServiceHealth(run, [first, second, rate]), { agentMs: 1000, failedMs: 290, fraction: 0.29, failedRequests: 3, degraded: true });
  let window = null;
  for (const [index, degraded] of [true, false, false, false, true].entries()) {
    window = nextServiceWindow(window, null, String(index), degraded);
  }
  assert.equal(window.pause, "service_degraded");
  assert.equal(nextServiceWindow(window, null, "resume", false).pause, null);
  assert.equal(nextServiceWindow(window, null, "degraded", true).pause, "service_degraded");
  assert.equal(nextServiceWindow(window, { kind: "rate_limit" }, "429", true).pause, "rate_limit");
});

test("connection streak ignores running rows, resets on completed responses, and never counts HTTP errors", () => {
  const loss = { status: "failed", error_code: "provider_unavailable", http_status: null };
  const unavailable = { ...loss, http_status: 503 };
  const completed = { status: "completed" };
  assert.equal(consecutiveConnectionFailures([loss, loss, unavailable, loss, loss, completed, loss]), 2);
  const attempts = [loss, loss, { status: "running" }, loss, completed];
  assert.equal(consecutiveConnectionFailures(attempts), 3);
  assert.equal(nextServiceWindow(null, modelServiceIssue({ run: completed }, attempts), "lost").pause, "connection_failures");
});

test("network checks use unauthenticated 401s, record fake-IP paths, and stop periodic records on exit", async t => {
  const root = await mkdtemp("/private/tmp/eidos-network-probes-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = new Evidence(root, await redactor());
  assert.equal(possibleFakeIP("198.19.255.255"), true);
  assert.equal(possibleFakeIP("198.20.0.0"), false);
  assert.equal(possibleFakeIP("fd00::1"), true);
  await withLocalModel([], async agent => {
    const url = new URL(agent.model.custom.baseUrl + "/chat/completions");
    const options = { evidence, url, batch: "network", resolve: async () => ["198.18.2.3"], timeoutMs: 1000 };
    const snapshot = await checkNetworkStartup(options);
    assert.equal(snapshot.passed, true);
    assert.deepEqual(snapshot.dns, [{ address: "198.18.2.3", possibleFakeIP: true }]);
    assert.ok(snapshot.routes.some(route => route.address === "127.0.0.1" && route.interface === "lo0"));
    assert.equal(snapshot.probes.length, 3);
    assert.ok(snapshot.probes.every(probe => probe.httpStatus === 401 && Number.isInteger(probe.firstByteMs)));
    assert.equal((await checkNetworkStartup({ ...options, url: new URL("/unexpected", url) })).passed, false);
    assert.equal((await checkNetworkStartup({ ...options, resolve: async () => [] })).passed, false);
    const file = path.join(root, "network-probe.jsonl");
    const lines = async () => (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    await withNetworkProbes({ url, evidence, intervalMs: 10, timeoutMs: 1000 }, async () => {
      for (let poll = 0; poll < 50 && !(await lines()).some(row => row.phase === "periodic"); poll++) await delay(10);
      assert.ok((await lines()).some(row => row.phase === "periodic" && row.httpStatus === 401 && row.error === null));
    });
    const saved = await readFile(file, "utf8");
    await delay(25);
    assert.equal(await readFile(file, "utf8"), saved);
  });
});

test("history evaluation cancels a live Run after a protected build path is recorded", { timeout: 50_000 }, async t => {
  const root = await mkdtemp("/Users/Shared/eidos-live-build-read-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const { home } = await makeGoldenHome(root);
  const work = path.join(root, "trial");
  const evidenceDir = path.join(root, "evidence");
  const protectedRoot = path.join(root, "build-fixture");
  await Promise.all([mkdir(work), mkdir(evidenceDir), mkdir(protectedRoot)]);
  await initEvidence(evidenceDir);
  const sentinel = path.join(protectedRoot, "sentinel.json");
  await writeJson(sentinel, { local: true });
  const python = path.join(repo, ".venv", "bin", "python");
  const trial = await createTrial(work, home, null, { runtimePython: python });
  const revision = (await checked(git, ["rev-parse", "HEAD"], { cwd: repo })).toString().trim();
  const runtimeRoot = await freezeRuntimeSource(revision, root, await preparationEnvironment({ runs: root }));
  const task = { config: { taskId: "build-read-control", source: "eidos_history", expectedRunStatus: ["succeeded"],
    budget: { agentSeconds: 20, maxModelCalls: 8, diskMiB: 256 } }, prompt: "Run the scripted local detection check." };
  const result = await withLocalModel([{ id: "test-build-read", name: "run_shell",
    args: { command: "/bin/cat " + sentinel + "; /bin/sleep 30" } }],
  agent => runWorker({ trial, task, agent, python, runtimeRoot, apiKey: "local-build-read-key", evidenceDir,
    liveBuildAccessRoots: [protectedRoot.toLowerCase()] }));
  assert.equal(result.cancelReason, "build_access", JSON.stringify({ failure: result.failureCode, error: result.error }));
  assert.equal(result.run?.status, "canceled");
  assert.match(await readFile(path.join(evidenceDir, "lifecycle.jsonl"), "utf8"), /trial\/build_access/);
});

test("sudo lease makes one interactive call and stops renewals when it exits", async () => {
  const calls = [];
  const start = (args, options = {}) => {
    calls.push({ args, interactive: Boolean(options.interactive) });
    return { done: Promise.resolve({ code: 0 }) };
  };
  const stats = await withSudoLease({ start, renewMs: 5 }, async ({ stats }) => {
    await delay(40);
    return stats;
  });
  assert.deepEqual(calls[0], { args: ["-v"], interactive: true });
  assert.ok(stats.renewals > 0);
  assert.equal(calls.length, 1 + stats.renewals);
  assert.ok(calls.slice(1).every(call => call.args.join(" ") === "-n -v" && !call.interactive));
  await delay(12);
  assert.equal(calls.length, 1 + stats.renewals);
});

test("F batch holds a macOS idle sleep assertion through error cleanup and releases it on exit", {
  skip: process.platform !== "darwin", timeout: 5000,
}, async () => {
  const detail = `Details: caffeinate asserting on behalf of Process ID ${process.pid}`;
  const isActive = async () => {
    const assertions = await checked("/usr/bin/pmset", ["-g", "assertions"]);
    return assertions.toString().split("\n").some(line => line.trim() === detail);
  };
  assert.equal(await isActive(), false);
  await assert.rejects(withBatchAwake(async signal => {
    for (let attempt = 0; attempt < 20 && !await isActive(); attempt++) {
      await delay(50, undefined, { signal });
    }
    assert.equal(await isActive(), true);
    throw new Error("batch work failed");
  }), /batch work failed/);
  assert.equal(await isActive(), false);
});

test("sudo renewal failure signals the current work and takes precedence over a handoff failure", async () => {
  const start = (_args, options = {}) => ({ done: Promise.resolve({ code: options.interactive ? 0 : 1 }) });
  await assert.rejects(withSudoLease({ start, renewMs: 5 }, async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    assert.equal(signal.aborted, true);
    throw new Error("sudo 步骤失败（chown）");
  }), /sudo 续期失败/);
});

test("comparison assigns requested groups and bootstraps task differences, excluding incomplete pairs", () => {
  const summary = (passed, scored = 3, pending = 0) => ({ version: "2", grader: "g", base: "p", planned: scored + pending, passed, scored, pending, service: 0 });
  const old = new Map([["improved", summary(0)], ["regressed", summary(3)], ["failed", summary(0)], ["variable", summary(2)], ["pending", summary(1, 1, 2)]]);
  const next = new Map([["improved", summary(3)], ["regressed", summary(0)], ["failed", summary(0)], ["variable", summary(2)], ["pending", summary(3)]]);
  const result = pairResults(old, next);
  assert.deepEqual(result.pairs.map(pair => pair.group), ["旧失败新通过", "旧通过新失败", "两边都失败", "不稳定"]);
  assert.equal(result.interval.difference, 0);
  assert.ok(result.interval.lower < 0 && result.interval.upper > 0);
  assert.deepEqual(result.excluded.map(pair => pair.taskId), ["pending"]);
  assert.deepEqual(pairedInterval([1, 1], { draws: 30, seed: 5 }), { difference: 1, lower: 1, upper: 1, draws: 30, seed: 5 });
});

test("report shows ignored paths and build access and counts calls with incomplete usage", async t => {
  const runs = await mkdtemp("/private/tmp/eidos-report-build-access-");
  t.after(() => rm(runs, { recursive: true, force: true }));
  const directory = path.join(runs, "batches", "check");
  const attempt = path.join(directory, "one");
  const service = path.join(directory, "two");
  const grade = "grades/grade-01";
  await Promise.all([mkdir(path.join(attempt, grade), { recursive: true }), mkdir(service, { recursive: true })]);
  await writeJson(path.join(directory, "manifest.json"), { batch: "check", taskIds: ["one", "two"], build: {},
    agent: { model: { modelId: "test-model" }, reasoningSelection: "high" } });
  await writeJson(path.join(attempt, "result.json"), { grade, status: "fail", failureReasons: ["build_access"], buildAccessCount: 2,
    metrics: { modelCalls: 3, modelTokens: { input_tokens: { tokens: 10 }, output_tokens: { tokens: 7 } } } });
  await writeJson(path.join(attempt, grade, "checks.json"), { candidate: { ignoredChanges: [{ path: "docs/a|b.md" }, { path: "changelog/17.rst" }] } });
  const previous = { status: "unscored", runStatus: "failed", failureReasons: ["MODEL_REQUEST_FAILED"], service: null,
    metrics: { modelCalls: 2, modelTokens: { input_tokens: { tokens: 1 }, output_tokens: { tokens: null } } } };
  await writeJson(path.join(service, "result.json"), previous);
  await writeJson(path.join(service, "manifest.json"), { runtime: { run: { status: "failed", errorCode: "MODEL_REQUEST_FAILED" } } });
  await writeJson(path.join(attempt, "manifest.json"), { startedAt: "2026-11-30T03:00:00Z", endedAt: "2026-11-30T03:03:00Z" });
  await new Evidence(directory, await redactor()).record("network-probe.jsonl", { phase: "periodic", at: "2026-11-30T03:01:00Z", httpStatus: 401, firstByteMs: 123 });
  await writeJson(path.join(service, "trajectory.json"), { modelAttempts: [{ status: "failed", error_code: "provider_timeout" }] });
  const result = await report({ roots: { runs, privateRoot: path.join(runs, "private") }, batch: "check", redact: await redactor(), keyAvailable: false });
  const text = await readFile(result.output, "utf8");
  assert.match(text, /build_access 次数 \| 忽略文件数 \| 忽略路径/);
  assert.match(text, /\| 2 \| 2 \| <code>docs\/a&#124;b\.md<\/code>、<code>changelog\/17\.rst<\/code>/);
  assert.match(text, /two \| service_error/);
  assert.match(text, /补齐 1 次服务异常分类/);
  assert.match(text, /主模型共 5 次调用。1\/2 次主模型尝试记录了输入与输出用量。合计已记录 11 输入 token 和 7 输出 token/);
  assert.match(text, /2026-11-30T03:01:00Z \| one \| 401 \| 123/);
  assert.deepEqual(await readJson(path.join(service, "result.json")), previous);
});

test("runner pauses on loopback 429s, repeated disconnects, and degraded trials, then resumes only pending attempts", { timeout: 100_000 }, async t => {
  // The native Shell probe requires a trial outside the shared system temp root.
  const runs = await mkdtemp("/Users/Shared/eidos-runner-rate-limit-");
  t.after(() => rm(runs, { recursive: true, force: true }));
  const roots = { runs };
  const taskId = "reliability-cancel-shell";
  const { config } = await readTask(taskId);
  const fixture = fixturePaths(roots, taskId);
  await mkdir(fixture.root, { recursive: true });
  await writeJson(fixture.calibration, { taskVersion: config.taskVersion, graderId: config.graderId, status: "passed" });
  const batch = "rate-limit";
  const options = { roots, batch, taskIds: [taskId], apiKey: "test-credential", redact: await redactor("test-credential"),
    fake: "formal-rehearsal", repeat: 2, budgetMs: 25_000 };
  const dir = path.join(runs, "batches", batch, taskId);
  const first = path.join(dir, "trial-01", "result.json");
  const second = path.join(dir, "trial-02", "result.json");
  const paused = await runBatch({ ...options, rehearsalStep: "rate-limit" });
  assert.equal(paused.state, "paused");
  assert.equal(paused.reason, "rate_limit");
  assert.equal((await readJson(first)).status, "service_error");
  assert.equal((await readJson(path.join(path.dirname(first), "manifest.json"))).runtime.cancelReason, "provider_rate_limit");
  await assert.rejects(readFile(second), { code: "ENOENT" });
  const original = await readFile(first, "utf8");
  assert.equal((await runBatch({ ...options, rehearsalStep: "normal" })).state, "complete");
  assert.equal((await readJson(second)).runStatus, "succeeded");
  assert.equal(await readFile(first, "utf8"), original);

  const resultPath = (batchName, number) => path.join(runs, "batches", batchName, taskId, `trial-0${number}`, "result.json");
  const disconnected = { ...options, batch: "disconnects", rehearsalStep: "disconnect" };
  const networkPause = await runBatch(disconnected);
  assert.equal(networkPause.reason, "connection_failures");
  const interrupted = await readJson(resultPath(disconnected.batch, 1));
  assert.equal(interrupted.connectionFailures, 3);
  assert.equal(interrupted.service?.kind, "connection_failures");
  assert.ok(interrupted.failureReasons.includes("provider_connection_failures"));
  await assert.rejects(readFile(resultPath(disconnected.batch, 2)), { code: "ENOENT" });

  const degradation = { ...options, batch: "degraded", repeat: 3, rehearsalStep: "disconnect-once" };
  const degradedPause = await runBatch(degradation);
  assert.equal(degradedPause.reason, "service_degraded");
  assert.equal(degradedPause.trial, `${taskId}/trial-02`);
  for (const number of [1, 2]) {
    const row = await readJson(resultPath(degradation.batch, number));
    assert.equal(row.status, "service_degraded");
    assert.ok(row.serviceHealth.fraction > 0.2);
    assert.equal(row.runStatus, "succeeded");
  }
  await assert.rejects(readFile(resultPath(degradation.batch, 3)), { code: "ENOENT" });
  assert.equal((await runBatch({ ...degradation, rehearsalStep: "normal" })).state, "complete");
  assert.equal((await readJson(resultPath(degradation.batch, 3))).runStatus, "succeeded");
});
