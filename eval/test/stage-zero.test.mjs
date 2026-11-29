import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { attempt, eventCursor, pollRecorder, rejectEscalation } from "../adapters/eidos.mjs";
import { freezeData } from "../lib/capture.mjs";
import { Evidence, FILE_BYTES, auditEvidence, compareHomeMarkers, homeMarkers, initEvidence, redactor } from "../lib/evidence.mjs";
import { createTrial, freezeRuntimeSource, makeGoldenHome, readTask, removeModelFiles } from "../lib/fixtures.mjs";
import { checkProviderProbe, providerPreflight } from "../lib/preflight.mjs";
import { report } from "../lib/report.mjs";
import { runBatch } from "../lib/runner.mjs";
import { checked, evalRoot, git, isolatedEnvironment, readJson, repo } from "../lib/system.mjs";

const key = "eval-test-key-68363a99-not-a-credential";
const taskId = "eidos-revoked-snapshots";

async function temp(t, parent = "/private/tmp") {
  const root = await mkdtemp(path.join(parent, "eidos-eval-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function lines(file) {
  return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

test("event/list cursor handles overlapping events and keeps authoritative ordering", async () => {
  const written = [];
  const cursors = [];
  const pages = [
    { items: [{ eventId: 1 }, { eventId: 1 }, { eventId: 3 }], throughEventId: 3, hasMore: true },
    { items: [{ eventId: 3 }, { eventId: 5 }], throughEventId: 5, hasMore: false },
    { items: [{ eventId: 5 }, { eventId: 9 }], throughEventId: 9, hasMore: false },
  ];
  const drain = eventCursor(async after => { cursors.push(after); return pages.shift(); }, async event => written.push(event.eventId));
  await drain();
  await drain();
  assert.deepEqual(cursors, [0, 3, 5]);
  assert.deepEqual(written, [1, 3, 5, 9]);
});

test("poll journal skips unchanged progress after repeated session reads", async () => {
  const records = [];
  const poll = pollRecorder({ record: async (file, entry) => records.push({ file, entry }) });
  const params = { sessionId: "session", itemLimit: 1 };
  const running = { run: { id: "run", status: "running" }, throughEventId: 5 };
  for (let index = 0; index < 200; index += 1) await poll("session/read", params, { ...running });
  await poll("event/list", { afterEventId: 5 }, null);
  await poll("session/read", params, { ...running, throughEventId: 6 });
  await poll("session/read", params, { ...running, run: { ...running.run, status: "canceled" }, throughEventId: 6 });
  assert.deepEqual(records.map(({ entry }) => [entry.method, entry.result.throughEventId, entry.result.run.status]), [
    ["session/read", 5, "running"], ["session/read", 6, "running"], ["session/read", 6, "canceled"],
  ]);
});

test("client rejects risky and review-fallback approval requests and records each decision", () => {
  const cases = [
    { id: "reserved", kind: "permission_request", requiresHumanConfirmation: true },
    { id: "fallback", kind: "command_execution", reviewFallback: "Permission unclear" },
  ];
  const records = [];
  for (const request of cases) {
    assert.deepEqual(rejectEscalation(request, (request, reply) => records.push({ request, reply })), { decision: "reject" });
  }
  assert.deepEqual(records, cases.map(request => ({ request, reply: { decision: "reject" } })));
});

test("evidence refuses an exact key in compressed blobs and redacts structured credentials", async t => {
  const root = await temp(t);
  const redact = await redactor(key);
  const evidence = new Evidence(root, redact);
  await evidence.record("protocol.jsonl", { apiKey: key, headers: { Authorization: `Bearer ${key}` }, note: key });
  assert.equal(await evidence.bytes("blob.gz", gzipSync(Buffer.from(key))), false);
  assert.equal(evidence.incomplete.has("credential_detected"), true);
  const [line] = await lines(path.join(root, "protocol.jsonl"));
  assert.deepEqual(line, { apiKey: "[REDACTED]", headers: "[REDACTED]", note: "[REDACTED]" });
  assert.equal((await auditEvidence(root, redact)).passed, true);
});

test("HOME check distinguishes a changed .eidos directory from an absent .dsh", async t => {
  const root = await temp(t);
  const eidos = path.join(root, ".eidos");
  await mkdir(eidos);
  const before = await homeMarkers(root);
  await utimes(eidos, 1, 2);
  const check = compareHomeMarkers(before, await homeMarkers(root));
  assert.equal(check.unchanged, false);
  assert.equal(check.directories[".eidos"].unchanged, false);
  assert.ok(check.directories[".eidos"].changedFields.includes("modifiedNs"));
  assert.deepEqual(check.directories[".dsh"], {
    before: { state: "absent" }, after: { state: "absent" }, changedFields: [], unchanged: true,
  });
});

test("provider probe requires a reply, usage, and a clean request", () => {
  const response = { status: "completed", error_code: null, usage_json: { input_tokens: 12, output_tokens: 2, cache_read_tokens: 0 },
    retry_decision_json: JSON.stringify({ transportRetryCount: 0 }) };
  const input = { result: { runStatus: "succeeded", control_pass: true, metrics: { toolCalls: 0 } },
    trajectory: { modelAttempts: [response] }, answer: "EIDOS_EVAL_READY", workspaceBytes: 0 };
  assert.equal(checkProviderProbe(input).passed, true);
  assert.deepEqual(checkProviderProbe({ ...input, trajectory: { modelAttempts: [{ ...response, usage_json: null }] } }).failureReasons, ["probe_usage_missing"]);
  assert.deepEqual(checkProviderProbe({ ...input, trajectory: { modelAttempts: [{ status: "failed", error_code: "provider_unavailable" }, response] },
    result: { ...input.result, runStatus: "canceled", control_pass: false, failureReasons: ["budget_time"] }, answer: "" }).failureReasons,
  ["budget_time", "probe_model_retry", "provider_unavailable"]);
  const retried = { ...response, retry_decision_json: JSON.stringify({ transportRetryCount: 1 }) };
  assert.deepEqual(checkProviderProbe({ ...input, trajectory: { modelAttempts: [retried] } }).failureReasons, ["probe_model_retry"]);
  assert.deepEqual(checkProviderProbe({ ...input, workspaceBytes: 18 }).failureReasons, ["probe_side_effect"]);
});

test("fake Runtime run saves redacted evidence, deduplicates events and does not replace a started trial", { timeout: 60_000 }, async t => {
  const root = await temp(t);
  const roots = { runs: path.join(root, "runs"), privateRoot: path.join(root, "private") };
  const redact = await redactor(key);
  const options = { roots, batch: "smoke", taskIds: [taskId], redact, apiKey: key, fake: "1" };
  await runBatch(options);
  const batchDir = path.join(roots.runs, "batches", options.batch);
  const directory = path.join(batchDir, taskId);
  const result = await readJson(path.join(directory, "result.json"));
  assert.equal(result.runStatus, "succeeded");
  assert.equal(result.control_pass, true);
  assert.equal(result.metrics.modelCalls, 2);
  assert.equal(result.metrics.toolCalls, 1);
  const observed = await readJson(path.join(directory, "checks.json"));
  assert.equal(observed.credentials.passed, true);
  assert.equal(observed.home.unchanged, true);
  assert.equal(observed.home.accessCoverage, "partial");
  assert.equal(observed.home.directories[".eidos"].unchanged, true);
  assert.equal(observed.home.directories[".dsh"].unchanged, true);
  const protocol = await lines(path.join(directory, "protocol.jsonl"));
  assert.equal(protocol.find(entry => entry.type === "request" && entry.method === "model/create")?.params.apiKey, "[REDACTED]");
  assert.equal(protocol.find(entry => entry.type === "request" && entry.method === "run/start")?.params.reasoningSelection, "high");
  assert.ok(protocol.filter(entry => entry.method === "event/list").every(entry => entry.type === "poll"));
  const lifecycle = await lines(path.join(directory, "lifecycle.jsonl"));
  assert.ok(lifecycle.some(entry => entry.method === "runtime/exit" && entry.code === 0));
  assert.ok(lifecycle.some(entry => entry.method === "run/final" && entry.result.status === "succeeded"));
  assert.ok((await lines(path.join(directory, "observations.jsonl"))).some(entry => entry.event === "worker_exit" && entry.residual.length === 0));
  const events = await lines(path.join(directory, "events.jsonl"));
  assert.ok(events.length > 0);
  assert.equal(new Set(events.map(event => event.eventId)).size, events.length);
  for (const file of ["data-snapshot/models.json", "../../trials/smoke/eidos-revoked-snapshots"]) {
    await assert.rejects(lstat(path.join(directory, file)), { code: "ENOENT" });
  }
  assert.ok((await lstat(path.join(directory, "data-snapshot/state.sqlite"))).size > 0);
  assert.deepEqual((await readJson(path.join(directory, "snapshot-inventory.json"))).omissions, []);
  assert.doesNotMatch(await readFile(path.join(directory, "stderr.jsonl"), "utf8"), /HTTP Request:|resource\/install/);
  const before = await readFile(path.join(directory, "result.json"), "utf8");
  await runBatch(options);
  assert.equal(await readFile(path.join(directory, "result.json"), "utf8"), before);
  const summary = await report({ roots, batch: options.batch, redact, keyAvailable: true });
  assert.equal(summary.audit.passed, true);
  assert.match(await readFile(summary.output, "utf8"), /无变化 \| 无变化 \| \[0\]/);
});

test("budget cancellation survives a full protocol log and snapshot omissions are explained", { timeout: 45_000 }, async t => {
  const root = await temp(t);
  const golden = await makeGoldenHome(root);
  const trialRoot = path.join(root, "trial");
  const evidenceDir = path.join(root, "evidence");
  await mkdir(trialRoot);
  await mkdir(evidenceDir);
  await mkdir(path.join(evidenceDir, "artifacts"));
  await initEvidence(evidenceDir);
  const trial = await createTrial(trialRoot, golden.home, null, { fake: true });
  const env = isolatedEnvironment(trial.home, trial.temp);
  const revision = (await checked(git, ["-C", repo, "rev-parse", "HEAD"], { env })).toString().trim();
  const runtimeRoot = await freezeRuntimeSource(revision, root, env);
  const agent = await readJson(path.join(evalRoot, "agents", "ark-coding-plan.json"));
  const task = await readTask(taskId);
  const redact = await redactor(key);
  const bytes = 8192;
  const evidence = new Evidence(evidenceDir, redact, { fileBytes: bytes });
  await evidence.record("protocol.jsonl", { padding: "x".repeat(bytes - 20) });
  const runtime = await attempt({ trial, task, agent, python: path.join(repo, ".venv", "bin", "python"), runtimeRoot,
    apiKey: key, fake: "1", evidence, budgetMs: 0 });
  assert.equal(runtime.cancelReason, "budget_time");
  assert.equal(runtime.run?.status, "canceled");
  assert.equal(runtime.exitCode, 0);
  assert.equal(evidence.incomplete.has("protocol.jsonl"), true);
  assert.equal(evidence.incomplete.has("lifecycle.jsonl"), false);
  const lifecycle = await lines(path.join(evidenceDir, "lifecycle.jsonl"));
  assert.ok(lifecycle.some(entry => entry.type === "request" && entry.method === "run/cancel" && entry.reason === "budget_time"));
  assert.ok(lifecycle.some(entry => entry.method === "run/final" && entry.result.status === "canceled"));
  assert.ok(lifecycle.some(entry => entry.type === "response" && entry.method === "runtime/shutdown"));
  assert.ok(lifecycle.some(entry => entry.method === "runtime/exit" && entry.code === 0));
  assert.equal((await lines(path.join(evidenceDir, "protocol.jsonl"))).length, 1);

  await t.test("snapshot records size and type omissions and excludes credentials and the derived index", async () => {
    const large = path.join(trial.data, "large-file");
    await writeFile(large, "");
    await truncate(large, FILE_BYTES + 1);
    await symlink(path.join(trial.data, "models.json"), path.join(trial.data, "unsupported-link"));
    await writeFile(path.join(trial.data, "repository.sqlite"), "derived test index");
    const copy = new Evidence(evidenceDir, redact);
    assert.ok(await freezeData(trial, copy));
    assert.equal(copy.incomplete.has("data-snapshot"), true);
    const inventory = await readJson(path.join(evidenceDir, "snapshot-inventory.json"));
    assert.deepEqual(inventory.omissions.find(entry => entry.path === "large-file"),
      { path: "large-file", reason: "file_size_limit", bytes: FILE_BYTES + 1 });
    assert.ok(inventory.omissions.some(entry => entry.path === "unsupported-link" && entry.reason === "unsupported_entry"));
    assert.ok(inventory.exclusions.some(entry => entry.path === "repository.sqlite" && entry.reason === "derived_repository_index"));
    assert.ok(inventory.exclusions.some(entry => entry.path === "models.json" && entry.reason === "model_credentials"));
    assert.equal((await auditEvidence(evidenceDir, redact)).passed, true);
  });
  await removeModelFiles(trial.data);
});

test("preflight saves both isolated attempts and refuses to pass on the fake model", { timeout: 60_000 }, async t => {
  const root = await temp(t);
  const roots = { runs: path.join(root, "runs"), privateRoot: path.join(root, "private") };
  const batch = "preflight";
  await assert.rejects(providerPreflight({ roots, batch, fake: "1", apiKey: key, redact: await redactor(key) }), /方舟预检未通过/);
  const directory = path.join(roots.runs, "batches", batch);
  const preflight = await readJson(path.join(directory, "preflight.json"));
  assert.equal(preflight.status, "fail");
  assert.deepEqual(preflight.probes.map(probe => probe.taskId), ["provider-probe-1", "provider-probe-2"]);
  assert.ok(preflight.probes.every(probe => probe.failureReasons.includes("probe_fake_model")));
  assert.equal((await readJson(path.join(directory, "credential-audit.json"))).passed, true);
});

test("fake network-Shell request receives a refusal over RuntimeClient when native Shell is available", { timeout: 45_000 }, async t => {
  // Eidos allows system /tmp writes. Its native self-test needs an external
  // temporary root to exercise the denied-write cases.
  const root = await temp(t, "/Users/Shared");
  const roots = { runs: path.join(root, "runs"), privateRoot: path.join(root, "private") };
  const batch = "approvals";
  await runBatch({ roots, batch, taskIds: [taskId], redact: await redactor(key), apiKey: key, fake: "network-shell" });
  const directory = path.join(roots.runs, "batches", batch, taskId);
  const manifest = await readJson(path.join(directory, "manifest.json"));
  assert.equal(manifest.runtime.health?.state, "ready");
  if (!manifest.runtime.initialize.capabilities.runShell) {
    t.skip("Runtime 的原生 Seatbelt 自检未通过");
    return;
  }
  assert.equal(manifest.runtime.escalations.length, 1);
  const replies = (await lines(path.join(directory, "protocol.jsonl"))).filter(entry => entry.type === "approval_response");
  assert.deepEqual(replies.map(({ result }) => result), [{ decision: "reject" }]);
  const controlReplies = (await lines(path.join(directory, "lifecycle.jsonl"))).filter(entry => entry.type === "approval_response");
  assert.deepEqual(controlReplies.map(({ result }) => result), [{ decision: "reject" }]);
  const trajectory = await readJson(path.join(directory, "trajectory.json"));
  assert.equal(trajectory.approvals[0]?.status, "rejected");
});
