import path from "node:path";
import { Evidence, auditEvidence, readRegular } from "./evidence.mjs";
import { batchDirectory, runBatch } from "./runner.mjs";
import { readJson } from "./system.mjs";

const probeTasks = [1, 2].map(index => ({
  config: { taskId: `provider-probe-${index}`, expectedRunStatus: ["succeeded"],
    budget: { agentSeconds: 90, maxModelCalls: 3, diskMiB: 256 } },
  prompt: "Reply with EIDOS_EVAL_READY. Do not call any tools or change any files.",
}));

export function checkProviderProbe({ result, trajectory, answer, workspaceBytes }) {
  const modelAttempts = (trajectory?.modelAttempts ?? []).map(row => {
    const retry = row.retry_decision_json ? JSON.parse(row.retry_decision_json) : null;
    return { status: row.status, errorCode: row.error_code, httpStatus: row.http_status, durationMs: row.duration_ms,
      retryCause: retry?.cause ?? retry?.lastRetryReason ?? null, transportRetries: retry?.transportRetryCount ?? null,
      usage: row.usage_json };
  });
  const reasons = new Set(result?.failureReasons ?? []);
  if (!result || !trajectory || answer === null || workspaceBytes === null) reasons.add("probe_evidence_missing");
  if (result?.fake) reasons.add("probe_fake_model");
  if (!result?.control_pass && !reasons.size) reasons.add("probe_control_failed");
  if (modelAttempts.length > 1 || modelAttempts.some(attempt => attempt.transportRetries > 0)) reasons.add("probe_model_retry");
  for (const attempt of modelAttempts) if (attempt.errorCode) reasons.add(attempt.errorCode);
  if (result?.runStatus === "succeeded") {
    const response = modelAttempts[0];
    if (!answer?.trim() || response?.status !== "completed") reasons.add("probe_response_missing");
    else if (response.transportRetries === null) reasons.add("probe_retry_unverified");
    if (!["input_tokens", "output_tokens"].every(field => Number.isSafeInteger(response?.usage?.[field]) && response.usage[field] > 0)) {
      reasons.add("probe_usage_missing");
    }
    if (result.metrics?.toolCalls !== 0 || workspaceBytes !== 0) reasons.add("probe_side_effect");
  } else if (!reasons.size) {
    reasons.add("probe_run_failed");
  }
  return { passed: reasons.size === 0, failureReasons: [...reasons], runStatus: result?.runStatus ?? null,
    elapsedMs: result?.timingMs?.agentMs ?? null, modelAttempts };
}

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function providerPreflight(options) {
  await runBatch({ ...options, preflightTasks: probeTasks });
  const { roots, batch, redact } = options;
  const directory = batchDirectory(roots, batch);
  const evidence = new Evidence(directory, redact);
  const probes = [];
  for (const { config: { taskId } } of probeTasks) {
    const taskDir = path.join(directory, taskId);
    const [result, trajectory, answer, patch] = await Promise.all([
      optional(() => readJson(path.join(taskDir, "result.json"))),
      optional(() => readJson(path.join(taskDir, "trajectory.json"))),
      optional(() => readRegular(path.join(taskDir, "answer.md"))),
      optional(() => readRegular(path.join(taskDir, "workspace.patch"))),
    ]);
    probes.push({ taskId, ...checkProviderProbe({ result, trajectory, answer: answer?.toString("utf8") ?? null,
      workspaceBytes: patch?.length ?? null }) });
  }
  const summary = { schemaVersion: 1, batch, status: probes.every(probe => probe.passed) ? "pass" : "fail", probes };
  await evidence.json("preflight.json", summary);
  const audit = await auditEvidence(directory, redact);
  await evidence.json("credential-audit.json", { ...audit, checkedExactKey: Boolean(options.apiKey) });
  if (!audit.passed) {
    await evidence.json("preflight.json", { ...summary, status: "fail", failureReasons: ["credential_audit_failed"] });
    throw new Error(`方舟预检凭据检查失败。见 ${path.join(directory, "credential-audit.json")}`);
  }
  const output = path.join(directory, "preflight.json");
  if (summary.status !== "pass") throw new Error(`方舟预检未通过。见 ${output}`);
  console.log(`方舟预检通过。见 ${output}`);
}
