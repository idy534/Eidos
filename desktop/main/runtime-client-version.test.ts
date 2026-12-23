import assert from "node:assert/strict";
import test from "node:test";

import { buildInitializeParams, UNSPECIFIED_CLIENT_VERSION } from "./runtime-client.js";
import { shouldKeepAwake } from "./keep-awake.js";
import { clearRuntimeState, trackApprovalWait, updateActiveRunProjection, type PendingApprovalEntry, type RuntimeActiveRunEntry } from "./runtime-process-state.js";

test("buildInitializeParams uses supplied clientVersion instead of hardcoded 0.3.0", () => {
  assert.deepEqual(buildInitializeParams("0.5.7"), {
    client: { name: "eidos-desktop", version: "0.5.7" },
    protocolVersion: 1,
  });
  assert.equal(buildInitializeParams("").client.version, UNSPECIFIED_CLIENT_VERSION);
});

test("buildInitializeParams reports the interface language when Desktop has one", () => {
  assert.equal(buildInitializeParams("0.5.7", "en").language, "en");
  assert.equal("language" in buildInitializeParams("0.5.7"), false);
});

test("clearRuntimeState clears active runs and settles pending approvals", () => {
  const activeRuns = new Map<string, RuntimeActiveRunEntry>([
    ["run-1", { sessionId: "session-1", status: "running" }],
  ]);
  const decisions: string[] = [];
  const pendingApprovals = new Map<string, PendingApprovalEntry>([
    [
      "approval-1",
      {
        request: {
          id: "approval-1",
          sessionId: "session-1",
          runId: "run-1",
          itemId: "item-1",
          toolCallId: "tool-1",
          kind: "command_execution",
          summary: "Run shell",
          command: "echo hi",
          cwd: ".",
          networkEnabled: false,
          timeoutSeconds: 10,
        },
        resolve: (value) => decisions.push(value.decision),
      },
    ],
  ]);

  clearRuntimeState(activeRuns, pendingApprovals);

  assert.equal(activeRuns.size, 0);
  assert.equal(pendingApprovals.size, 0);
  assert.deepEqual(decisions, ["reject"]);
});

test("an approval recovered without a Run notification participates in keep-awake", () => {
  const activeRuns = new Map<string, RuntimeActiveRunEntry>();
  const approval = { runId: "run-1", sessionId: "session-1" };
  const progress = { ...approval, itemId: "item-1", stepIndex: 2, totalSteps: 3, actionTitle: "Review" };
  const keepAwake = (humanWaitRunIds = new Set<string>()) => shouldKeepAwake(
    Array.from(activeRuns, ([id, { status }]) => ({ id, status })),
    humanWaitRunIds,
  );

  updateActiveRunProjection(activeRuns, { method: "run/approvalReviewProgress", params: { ...progress, stage: "finished" } });
  assert.equal(keepAwake(), false);
  updateActiveRunProjection(activeRuns, { method: "run/approvalReviewProgress", params: { ...progress, stage: "evaluating" } });
  assert.equal(keepAwake(), true);
  assert.equal(keepAwake(new Set([approval.runId])), false);

  updateActiveRunProjection(activeRuns, {
    method: "run/completed",
    params: { sessionId: approval.sessionId, run: {
      id: approval.runId, sessionId: approval.sessionId, userInput: "Review", status: "succeeded",
      modelId: "deepseek-v4-flash", modelStepCount: 1, createdAt: 1, startedAt: 1, updatedAt: 2,
    } },
  });
  assert.equal(keepAwake(), false);

  trackApprovalWait(activeRuns, approval);
  assert.equal(keepAwake(new Set([approval.runId])), false);
  assert.equal(keepAwake(), true);
  activeRuns.set(approval.runId, { sessionId: approval.sessionId, status: "waiting_input" });
  trackApprovalWait(activeRuns, approval);
  assert.equal(keepAwake(), false);
});
