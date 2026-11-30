export const servicePauseExitCode = 75;
export const serviceFailurePolicy = Object.freeze({ degradedFraction: 0.2, windowSize: 5, degradedTrials: 2, connectionFailures: 3 });
const timedFailures = new Set(["provider_unavailable", "provider_timeout", "rate_limited"]);
const limit = 2;
const providerCodes = new Set(["provider_unavailable", "provider_timeout", "model_stream_interrupted", "stream_interrupted", "MODEL_STREAM_INTERRUPTED"]);
const transientHttp = new Set([408, 425, 500, 502, 503, 504, 529]);

export function consecutiveConnectionFailures(attempts) {
  let current = 0;
  let longest = 0;
  for (const row of attempts) {
    if (row.status === "running") continue;
    const lostConnection = row.status === "failed" && row.http_status == null
      && (row.error_code === "provider_unavailable" || row.transport_diagnostic === "connection_failed");
    current = lostConnection ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

export function modelServiceHealth(record, attempts) {
  const start = record.run?.startedAt;
  const agentMs = record.phases?.agentMs;
  if (!Number.isFinite(start) || !Number.isFinite(agentMs) || agentMs <= 0) return null;
  const failures = attempts.filter(row => row.status === "failed" && (timedFailures.has(row.error_code) || row.http_status === 429));
  const end = start + agentMs;
  const intervals = failures.flatMap(row => {
    if (!Number.isFinite(row.started_at)) return [];
    const finished = Number.isFinite(row.duration_ms) ? row.started_at + row.duration_ms : row.completed_at;
    if (!Number.isFinite(finished)) return [];
    const left = Math.max(start, row.started_at);
    const right = Math.min(end, finished);
    return right > left ? [[left, right]] : [];
  }).sort(([left], [right]) => left - right);
  // Model attempts from parallel work can overlap. Count the shared time once.
  let failedMs = 0;
  let coveredUntil = start;
  for (const [left, right] of intervals) {
    failedMs += Math.max(0, right - Math.max(left, coveredUntil));
    coveredUntil = Math.max(coveredUntil, right);
  }
  const fraction = failedMs / agentMs;
  return { agentMs, failedMs, fraction, failedRequests: failures.length, degraded: fraction > serviceFailurePolicy.degradedFraction };
}

export function modelServiceIssue(record, attempts, connectionFailures = consecutiveConnectionFailures(attempts)) {
  const failed = attempts.filter(row => row.status === "failed");
  const quota = failed.find(row => row.http_status === 402 || row.transport_diagnostic === "insufficient_quota");
  if (quota || record.cancelReason === "provider_quota") return { kind: "quota", httpStatus: quota?.http_status ?? null, modelAttemptId: quota?.id };
  const rate = failed.find(row => row.http_status === 429 || row.error_code === "rate_limited");
  if (rate || record.run?.errorCode === "MODEL_RATE_LIMITED" || record.cancelReason === "provider_rate_limit") {
    return { kind: "rate_limit", httpStatus: rate?.http_status ?? null, modelAttemptId: rate?.id };
  }
  if (connectionFailures >= serviceFailurePolicy.connectionFailures || record.cancelReason === "provider_connection_failures") {
    return { kind: "connection_failures", httpStatus: null };
  }
  if (record.run?.status !== "failed") return null;
  const last = attempts.at(-1);
  if (last?.status === "failed" && (providerCodes.has(last.error_code) || transientHttp.has(last.http_status))) {
    return { kind: "provider_error", httpStatus: last.http_status, modelAttemptId: last.id };
  }
  return record.run?.errorCode === "MODEL_STREAM_INTERRUPTED" ? { kind: "provider_error", httpStatus: null } : null;
}

export function nextServiceWindow(previous, service, trialId, degraded = false) {
  const consecutive = service?.kind === "provider_error" ? (previous?.pause ? 0 : previous?.consecutive ?? 0) + 1 : 0;
  const recentDegraded = [...(previous?.recentDegraded ?? []), degraded].slice(-serviceFailurePolicy.windowSize);
  const pause = ["quota", "rate_limit", "connection_failures"].includes(service?.kind) ? service.kind
    : degraded && recentDegraded.filter(Boolean).length >= serviceFailurePolicy.degradedTrials ? "service_degraded"
      : consecutive >= limit ? "provider_error" : null;
  return { schemaVersion: 1, consecutive, recentDegraded, pause, trialId };
}
