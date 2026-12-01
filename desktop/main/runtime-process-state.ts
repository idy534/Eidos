import type { ApprovalDecision, ApprovalRequest, RuntimeNotification } from "../shared/index.js";

export interface RuntimeActiveRunEntry {
  sessionId: string;
  status: string;
  title?: string;
}

export interface PendingApprovalEntry {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

const TERMINAL_RUN_STATUSES = new Set(["stopped", "succeeded", "failed", "canceled", "interrupted"]);

export function trackApprovalWait(
  activeRuns: Map<string, RuntimeActiveRunEntry>,
  { runId, sessionId }: { runId: string; sessionId: string },
): void {
  // A recovered approval can be the first message for a Run in this Runtime process.
  if (!activeRuns.has(runId)) activeRuns.set(runId, { sessionId, status: "waiting_approval" });
}

export function updateActiveRunProjection(
  activeRuns: Map<string, RuntimeActiveRunEntry>,
  notification: RuntimeNotification,
): void {
  switch (notification.method) {
    case "run/started":
    case "run/updated":
    case "run/completed": {
      const { run } = notification.params;
      if (TERMINAL_RUN_STATUSES.has(run.status)) activeRuns.delete(run.id);
      else activeRuns.set(run.id, { sessionId: run.sessionId, status: run.status });
      break;
    }
    case "run/approvalReviewProgress":
      if (notification.params.stage !== "finished") trackApprovalWait(activeRuns, notification.params);
      break;
  }
}

export function clearRuntimeState(
  activeRuns: Map<string, RuntimeActiveRunEntry>,
  pendingApprovals: Map<string, PendingApprovalEntry>,
): void {
  activeRuns.clear();
  for (const [id, pending] of pendingApprovals) {
    pendingApprovals.delete(id);
    try {
      pending.resolve({ decision: "reject" });
    } catch {
      // Best-effort cleanup during runtime teardown.
    }
  }
}
