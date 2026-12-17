import assert from "node:assert/strict";
import test from "node:test";

import type { Item, Run, RuntimeNotification, SessionSnapshot } from "./contracts.js";
import {
  applyNotification,
  applyNotifications,
  applyQueuedRunChange,
  findActiveRun,
  groupSessionsByProject,
  sessionTooltipStatusPresentation,
  SnapshotReadCoordinator,
  taskStatusFromRun,
  taskStatusPresentation,
  terminalRunPresentation,
  RUNTIME_ERROR_MESSAGES,
  userFacingError,
  isQueuedMessage,
} from "./session-state.js";


const session = {
  id: "session-1",
  workspaceRoot: "/workspace",
  taskStatus: "new" as const,
  createdAt: 1,
  updatedAt: 1,
};

function run(status: Run["status"]): Run {
  return {
    id: "run-1",
    sessionId: session.id,
    userInput: "Inspect the project",
    status,
    modelId: "deepseek-v4-flash",
    modelStepCount: status === "running" ? 0 : 1,
    createdAt: 1,
    startedAt: 1,
    updatedAt: status === "running" ? 1 : 2,
    ...(status === "running" ? {} : { completedAt: 2 }),
  };
}

function assistant(content: string, status: Item["status"]): Item {
  return {
    id: "item-1",
    sessionId: session.id,
    runId: "run-1",
    ordinal: 2,
    kind: "assistant_message",
    status,
    createdAt: 1,
    content,
    ...(status === "in_progress" ? {} : { completedAt: 2 }),
  };
}

function snapshot(status: Run["status"], content: string): SessionSnapshot {
  return {
    session,
    runs: [run(status)],
    items: [assistant(content, status === "running" ? "in_progress" : "completed")],
    stepResolutions: [],
  };
}

test("queue changes keep Session ownership and never overwrite a started or newer Run", () => {
  const queued = run("queued");
  delete queued.startedAt;
  delete queued.completedAt;
  const value: SessionSnapshot = { session, runs: [queued], items: [{ ...assistant("old", "completed"), kind: "user_message" }], stepResolutions: [] };
  assert.equal(isQueuedMessage(queued), true);
  assert.equal(isQueuedMessage({ ...queued, startedAt: 1 }), false);
  const change = { kind: "updated" as const, sessionId: session.id, runId: queued.id, userInput: "new", updatedAt: 3 };
  const updated = applyQueuedRunChange(value, change)!;
  assert.equal(updated.runs[0]?.userInput, "new");
  assert.equal(updated.items[0]?.content, "new");
  assert.equal(applyQueuedRunChange(updated, { ...change, updatedAt: 1 }), updated);
  assert.equal(applyQueuedRunChange(value, { ...change, sessionId: "other-session" }), value);
  const running = { ...value, runs: [{ ...queued, status: "running" as const, startedAt: 2 }] };
  assert.equal(applyQueuedRunChange(running, change), running);
  const deleted = applyNotification(value, { method: "run/queueChanged", params: { change: { kind: "deleted", sessionId: session.id, runId: queued.id } } })!;
  assert.deepEqual(deleted.runs, []);
  assert.deepEqual(deleted.items, []);
});

test("a completion refresh supersedes an older in-flight snapshot read", () => {
  const reads = new SnapshotReadCoordinator();
  const initialRead = reads.select(session.id);
  const completionRefresh = reads.refresh(session.id);

  assert.ok(completionRefresh);
  assert.equal(reads.accept(initialRead, snapshot("running", "Done.")), undefined);

  const authoritative = snapshot("succeeded", "Done.");
  assert.equal(reads.accept(completionRefresh, authoritative), authoritative);
  assert.equal(authoritative.items[0]?.content, "Done.");
});

test("a snapshot below the accepted event waterline is rejected", () => {
  const reads = new SnapshotReadCoordinator();
  const current = reads.select(session.id);
  assert.ok(reads.accept(current, { ...snapshot("running", "new"), throughEventId: 8 }));
  const stale = reads.refresh(session.id);
  assert.ok(stale);
  assert.equal(
    reads.accept(stale, { ...snapshot("running", "old"), throughEventId: 7 }),
    undefined,
  );
});

test("a committed background title update refreshes the open session", () => {
  const result = applyNotification(snapshot("running", "working"), {
    method: "session/titleUpdated",
    params: { sessionId: session.id, title: "后台标题" },
  });

  assert.equal(result?.session.title, "后台标题");
});

test("approval lifecycle notifications do not mutate session facts", () => {
  const current = snapshot("running", "working");
  const notification: RuntimeNotification = {
    method: "approval/canceled",
    params: {
      sessionId: session.id,
      runId: "run-1",
      approvalId: "approval-1",
      status: "canceled",
    },
  };

  assert.equal(applyNotification(current, notification), current);
});

test("a completed assistant item without content preserves streamed text", () => {
  const streaming = snapshot("running", "Done.");
  const completedItem = assistant("", "completed");
  delete completedItem.content;
  const notification: RuntimeNotification = {
    method: "item/completed",
    params: {
      sessionId: session.id,
      runId: "run-1",
      item: completedItem,
    },
  };

  const result = applyNotification(streaming, notification);

  assert.equal(result?.items[0]?.content, "Done.");
  assert.equal(result?.items[0]?.status, "completed");
});

test("item deltas use offsets to ignore duplicates and gaps", () => {
  const current = snapshot("running", "🙂");
  const delta = (offset: number, value: string): RuntimeNotification => ({
    method: "item/delta",
    params: {
      sessionId: session.id,
      runId: "run-1",
      itemId: "item-1",
      sequence: offset + 1,
      offset,
      delta: value,
    },
  });

  assert.equal(applyNotification(current, delta(0, "🙂"))?.items[0]?.content, "🙂");
  assert.equal(applyNotification(current, delta(1, "x"))?.items[0]?.content, "🙂");
  assert.equal(applyNotification(current, delta(2, "x"))?.items[0]?.content, "🙂x");
});

test("applyNotifications coalesces consecutive item/delta bursts while preserving event order", () => {
  const current = snapshot("running", "Hi");
  const batch: RuntimeNotification[] = [
    {
      method: "item/delta",
      params: { sessionId: session.id, runId: "run-1", itemId: "item-1", sequence: 1, delta: ", " },
    },
    {
      method: "item/delta",
      params: { sessionId: session.id, runId: "run-1", itemId: "item-1", sequence: 2, delta: "world" },
    },
    {
      method: "run/completed",
      params: {
        sessionId: session.id,
        run: {
          id: "run-1",
          sessionId: session.id,
          status: "succeeded",
          modelId: "deepseek-v4-flash",
          modelStepCount: 1,
          createdAt: 1,
          updatedAt: 2,
          completedAt: 2,
        },
      },
    },
  ];
  const next = applyNotifications(current, batch);
  assert.equal(next?.items[0]?.content, "Hi, world");
  assert.equal(next?.runs[0]?.status, "succeeded");
});

test("an item update preserves content and merges the latest tool evidence", () => {
  const existing: Item = {
    id: "item-tool",
    sessionId: session.id,
    runId: "run-1",
    ordinal: 3,
    kind: "file_change",
    status: "in_progress",
    createdAt: 1,
    content: "partial result",
    toolCall: {
      id: "tool-1",
      itemId: "item-tool",
      modelStepIndex: 1,
      batchOrder: 0,
      providerCallId: "provider-1",
      toolName: "apply_patch",
      status: "running",
      startedAt: 1,
      changeDiff: "old diff",
    },
  };
  const incoming: Item = {
    ...existing,
    status: "completed",
    completedAt: 2,
    toolCall: {
      ...existing.toolCall!,
      status: "completed",
      resultJson: '{"ok":true}',
    },
  };
  delete incoming.content;

  const result = applyNotification(
    { session, runs: [], items: [existing], stepResolutions: [] },
    {
      method: "item/updated",
      params: { sessionId: session.id, runId: "run-1", item: incoming },
    },
  );

  assert.equal(result?.items[0]?.content, "partial result");
  assert.equal(result?.items[0]?.status, "completed");
  assert.equal(result?.items[0]?.toolCall?.status, "completed");
  assert.equal(result?.items[0]?.toolCall?.resultJson, '{"ok":true}');
});

test("a Shell rewrite removes the old intent and carries the displayed command", () => {
  const toolCall = {
    id: "shell-tool", itemId: "shell-item", modelStepIndex: 1, batchOrder: 0,
    providerCallId: "shell-provider", toolName: "run_shell", status: "running",
    startedAt: 1, argumentsJson: '{"command":"true"}',
  } as const;
  const existing: Item = {
    id: "shell-item", sessionId: session.id, runId: "run-1", ordinal: 1,
    kind: "command_execution", status: "in_progress", createdAt: 1,
    toolCall: { ...toolCall, displayIntent: "检查 Shell 是否可用" },
  };
  const snapshot = { session, runs: [], items: [existing], stepResolutions: [] };
  const updated = applyNotification(snapshot, {
    method: "item/updated",
    params: {
      sessionId: session.id, runId: existing.runId,
      item: { ...existing, toolCall: { ...toolCall, displayCommand: "pwd" } },
    },
  });
  assert.equal(updated?.items[0]?.toolCall?.displayIntent, undefined);
  assert.equal(updated?.items[0]?.toolCall?.displayCommand, "pwd");
  assert.equal(updated?.items[0]?.toolCall?.argumentsJson, toolCall.argumentsJson);
});

test("permission updates retain known arguments when display arguments are empty", () => {
  const argumentsJson = JSON.stringify({ permissions: { network: { enabled: true } } });
  const existing: Item = {
    id: "permission-item", sessionId: session.id, runId: "run-1", ordinal: 1,
    kind: "tool_call", status: "in_progress", createdAt: 1,
    toolCall: {
      id: "permission-tool", itemId: "permission-item", modelStepIndex: 1, batchOrder: 0,
      providerCallId: "permission-provider", toolName: "request_permissions",
      status: "running", startedAt: 1, argumentsJson,
    },
  };
  const changedArguments = JSON.stringify({ permissions: { fileSystem: [{ path: "/outside", access: "read" }] } });
  for (const incomingArguments of [undefined, "", "{}", changedArguments]) {
    const incoming: Item = {
      ...existing, status: "completed", toolCall: {
        ...existing.toolCall!, status: "completed",
        resultJson: JSON.stringify({ outcome: "success", code: "permission_granted" }),
      },
    };
    if (incomingArguments === undefined) delete incoming.toolCall!.argumentsJson;
    else incoming.toolCall!.argumentsJson = incomingArguments;
    const result = applyNotification({ session, runs: [], items: [existing], stepResolutions: [] }, {
      method: "item/updated",
      params: { sessionId: session.id, runId: "run-1", item: incoming },
    });
    assert.equal(result?.items[0]?.toolCall?.argumentsJson, incomingArguments === changedArguments ? changedArguments : argumentsJson);
    assert.equal(result?.items[0]?.toolCall?.status, "completed");
  }
});

test("a new run's user item stays after the preceding run's items", () => {
  const previousUser: Item = {
    id: "item-previous-user",
    sessionId: session.id,
    runId: "run-previous",
    ordinal: 1,
    kind: "user_message",
    status: "completed",
    createdAt: 1,
    content: "First question",
    completedAt: 1,
  };
  const previousAssistant: Item = {
    ...assistant("First answer", "completed"),
    id: "item-previous-assistant",
    runId: "run-previous",
  };
  const newUser: Item = {
    ...previousUser,
    id: "item-new-user",
    runId: "run-new",
    content: "Second question",
  };
  const result = applyNotification(
    {
      session,
      runs: [],
      items: [previousUser, previousAssistant],
      stepResolutions: [],
    },
    {
      method: "item/started",
      params: { sessionId: session.id, runId: newUser.runId, item: newUser },
    },
  );

  assert.deepEqual(result?.items.map((item) => item.id), [
    previousUser.id,
    previousAssistant.id,
    newUser.id,
  ]);
});

test("run completion replaces the active run with its terminal state", () => {
  const notification: RuntimeNotification = {
    method: "run/completed",
    params: { sessionId: session.id, run: run("canceled") },
  };

  const result = applyNotification(snapshot("running", "partial"), notification);

  assert.equal(result?.runs[0]?.status, "canceled");
});

test("every terminal run state has a user-facing presentation", () => {
  assert.deepEqual(terminalRunPresentation(run("succeeded")), {
    label: "已完成",
    tone: "success",
  });
  assert.deepEqual(terminalRunPresentation(run("failed")), {
    label: "任务执行失败，暂无详细说明",
    tone: "error",
  });
  assert.deepEqual(terminalRunPresentation(run("canceled")), {
    label: "任务已取消",
    tone: "neutral",
  });
  assert.deepEqual(terminalRunPresentation(run("interrupted")), {
    label: "任务执行已中断",
    tone: "warning",
  });
  assert.deepEqual(
    terminalRunPresentation({ ...run("stopped"), stopReason: "repeated_tool_call" }),
    {
      label: "模型重复相同操作且无新进展，任务已停止",
      tone: "warning",
    },
  );
  assert.deepEqual(
    terminalRunPresentation({ ...run("stopped"), stopReason: "max_effective_runtime" }),
    {
      label: "任务已停止",
      tone: "warning",
    },
  );
  assert.equal(terminalRunPresentation(run("running")), undefined);
});

test("presents completed conversation status independently of unknown tool outcomes", () => {
  const unresolved = {
    ...run("succeeded"),
    reconciliationRequired: true,
  };

  assert.deepEqual(terminalRunPresentation(unresolved), {
    label: "已完成",
    tone: "success",
  });
  assert.equal(taskStatusFromRun(unresolved), "completed");
});

test("uses generic stop messages for removed causes without explaining old mechanisms", () => {
  assert.deepEqual(terminalRunPresentation({ ...run("stopped"), stopReason: "completion_unconfirmed" }), {
    label: "任务已停止", tone: "warning",
  });
  assert.deepEqual(terminalRunPresentation({ ...run("interrupted"), stopReason: "side_effect_reconciliation_required" }), {
    label: "任务执行已中断", tone: "warning",
  });
});

test("maps a completed run with unknown operation evidence to a completed session", () => {
  assert.equal(
    taskStatusFromRun({ status: "succeeded", reconciliationRequired: true }),
    "completed",
  );
});

test("closed runtime business errors map to safe user-facing guidance", () => {
  assert.equal(
    userFacingError(
      new Error(
        "Error invoking remote method 'run:start': Error: EIDOS_RUNTIME_ERROR:RUN_ALREADY_ACTIVE",
      ),
    ),
    "当前已有一个 Run 正在执行，请先等待完成或取消。",
  );
  assert.equal(
    userFacingError(
      new Error("EIDOS_RUNTIME_ERROR:WORKSPACE_IDENTITY_CHANGED"),
    ),
    "任务目录的身份已经变化，Run 未启动。请刷新后重试。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:WORKSPACE_FILE_NOT_FOUND")),
    "文件不存在或已被移除。请从当前文件树重新选择。",
  );
  assert.equal(
    userFacingError(new Error("Error invoking remote method 'input:prepare': Error: EIDOS_RUNTIME_ERROR:WORKSPACE_SENSITIVE_PATH")),
    "所选路径受 Eidos 保护，无法添加引用或读取预览。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:WORKTREE_DIRTY")),
    "任务仍有未提交或冲突的变更，不能删除。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:REVIEW_ANCHOR_INVALID")),
    "Review Comment 的行位置已无效，请重新选择 Diff 行。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:GIT_REMOTE_OUTCOME_UNCERTAIN")),
    "上一次 Git 操作可能已产生外部变更。请先刷新并检查 Git/远端状态；再次执行将作为新的 Git 操作。",
  );
  assert.equal(
    userFacingError(new Error("provider secret details")),
    "操作失败，请稍后重试。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:INTERNAL_ERROR")),
    "发生内部错误，请稍后重试。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:UNKNOWN_FUTURE_CODE")),
    "发生内部错误，请稍后重试。",
  );
  for (const [code, message] of Object.entries(RUNTIME_ERROR_MESSAGES)) {
    assert.doesNotMatch(message, /日志|Runtime\s*诊断/i, `RUNTIME_ERROR_MESSAGES.${code} should not ask users to check logs`);
  }
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:PROJECT_HAS_SESSIONS")),
    "项目下还有任务，请先删除任务后再删除项目。",
  );
  assert.equal(
    userFacingError(new Error("Error invoking remote method 'project:create-folders': Error: EIDOS_RUNTIME_ERROR:PROJECT_WORKSPACE_INVALID")),
    "项目文件夹不可用。请检查所选文件夹后重试。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:HANDOFF_LOCAL_CONFLICT")),
    "当前工作树的修改无法安全同步到本地。请先处理本地冲突。",
  );
  assert.equal(
    userFacingError(new Error("EIDOS_RUNTIME_ERROR:HANDOFF_SOURCE_CHANGED")),
    "当前工作环境已经发生变化。请刷新后重试。",
  );
});

test("groups sort by most recent session activity, tasks stay newest first", () => {
  const groups = groupSessionsByProject([
    { ...session, id: "session-2", workspaceRoot: "/old", title: "第二期规划", createdAt: 10, updatedAt: 10 },
    {
      ...session,
      id: "session-3",
      workspaceRoot: "/new",
      title: "修复测试",
      createdAt: 5,
      updatedAt: 5,
    },
    { ...session, id: "session-1", workspaceRoot: "/old", title: "分析架构", createdAt: 1, updatedAt: 1 },
  ]);

  // /new earliest session (createdAt=5) > /old earliest session (createdAt=1), so /new sorts first
  assert.deepEqual(groups.map((group) => group.workspaceRoot), ["/new", "/old"]);
  assert.deepEqual(groups[0]?.sessions.map((item) => item.title), ["修复测试"]);
  assert.deepEqual(groups[1]?.sessions.map((item) => item.title), ["第二期规划", "分析架构"]);
});

test("projectless group is always pinned to the bottom", () => {
  const groups = groupSessionsByProject([
    { ...session, id: "p-session", workspaceRoot: "/project-ws", createdAt: 1, updatedAt: 1 },
    { ...session, id: "recent-a", projectless: true, workspaceRoot: "/chat/a", createdAt: 999, updatedAt: 999 },
  ]);

  // Even if projectless sessions are very recent, the group stays last
  assert.equal(groups.at(-1)?.key, "projectless");
  assert.equal(groups.at(-1)?.displayName, "最近");
});

test("sessions within project and recent groups sort by updatedAt while project group order stays stable", () => {
  const groups = groupSessionsByProject(
    [
      {
        ...session,
        id: "old-proj-historical",
        workspaceRoot: "/old",
        project: { id: "project-old", workspaceRoot: "/old", gitAvailable: false },
        title: "历史会话新运行",
        createdAt: 10,
        updatedAt: 500,
      },
      {
        ...session,
        id: "old-proj-newer",
        workspaceRoot: "/old",
        project: { id: "project-old", workspaceRoot: "/old", gitAvailable: false },
        title: "较新创建但未更新",
        createdAt: 200,
        updatedAt: 200,
      },
      {
        ...session,
        id: "new-proj-session",
        workspaceRoot: "/new",
        project: { id: "project-new", workspaceRoot: "/new", gitAvailable: false },
        title: "新项目会话",
        createdAt: 100,
        updatedAt: 100,
      },
      {
        ...session,
        id: "recent-old-active",
        projectless: true,
        workspaceRoot: "/chat/1",
        title: "历史闲聊新运行",
        createdAt: 5,
        updatedAt: 900,
      },
      {
        ...session,
        id: "recent-new-idle",
        projectless: true,
        workspaceRoot: "/chat/2",
        title: "较新闲聊",
        createdAt: 300,
        updatedAt: 300,
      },
    ],
    [
      { id: "project-old", workspaceRoot: "/old", gitAvailable: false, createdAt: 1, updatedAt: 1 },
      { id: "project-new", workspaceRoot: "/new", gitAvailable: false, createdAt: 50, updatedAt: 50 },
    ],
  );

  // Project group order stays anchored to project createdAt; recent group stays last.
  assert.deepEqual(groups.map((group) => group.key), ["project-new", "project-old", "projectless"]);
  // Within each group, sessions sort by latest run activity (updatedAt DESC).
  assert.deepEqual(
    groups.find((group) => group.key === "project-old")?.sessions.map((item) => item.id),
    ["old-proj-historical", "old-proj-newer"],
  );
  assert.deepEqual(
    groups.find((group) => group.key === "projectless")?.sessions.map((item) => item.id),
    ["recent-old-active", "recent-new-idle"],
  );
});

test("direct and managed threads group by explicit Project identity", () => {
  const managedWorktree = {
    worktreeId: "worktree-a",
    projectId: "project-a",
    repositoryRoot: "/repository",
    worktreeRoot: "/managed/a",
    baseRef: "main",
    baseCommit: "a".repeat(40),
    branch: "eidos/a",
    state: "active" as const,
  };
  const groups = groupSessionsByProject([
    {
      ...session,
      id: "managed-a",
      createdAt: 3,
      project: { id: "project-a", workspaceRoot: "/repository", gitAvailable: true },
      worktree: managedWorktree,
    },
    {
      ...session,
      id: "managed-b",
      createdAt: 2,
      project: { id: "project-a", workspaceRoot: "/repository", gitAvailable: true },
      worktree: {
        ...managedWorktree,
        worktreeId: "worktree-b",
        worktreeRoot: "/managed/b",
        branch: "eidos/b",
      },
    },
    {
      ...session,
      id: "direct-same-path",
      workspaceRoot: "/repository",
      project: { id: "project-direct", workspaceRoot: "/repository", gitAvailable: false },
      createdAt: 4,
    },
    {
      ...session,
      id: "direct-other",
      workspaceRoot: "/legacy",
      project: { id: "project-other", workspaceRoot: "/legacy", gitAvailable: false },
      createdAt: 1,
    },
  ]);

  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((group) => group.key), [
    "project-direct",
    "project-a",
    "project-other",
  ]);
  assert.deepEqual(
    groups.find((group) => group.key === "project-a")?.sessions.map((item) => item.id),
    ["managed-a", "managed-b"],
  );
  assert.equal(groups.find((group) => group.key === "project-a")?.gitAvailable, true);
  assert.equal(groups.find((group) => group.key === "project-direct")?.gitAvailable, false);
  assert.equal(groups.find((group) => group.key === "project-direct")?.displayName, "repository");
});

test("projectless sessions share the recent group", () => {
  const groups = groupSessionsByProject([
    { ...session, id: "chat-a", projectless: true, workspaceRoot: "/private/chat/a", createdAt: 3 },
    { ...session, id: "chat-b", projectless: true, workspaceRoot: "/private/chat/b", createdAt: 2 },
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.key, "projectless");
  assert.equal(groups[0]?.displayName, "最近");
  assert.equal(groups[0]?.projectId, undefined);
});

test("empty projects remain visible after their sessions are deleted", () => {
  const groups = groupSessionsByProject([], [
    {
      id: "project-empty",
      workspaceRoot: "/empty-project",
      gitAvailable: false,
      createdAt: 1,
      updatedAt: 1,
    },
  ]);

  assert.deepEqual(groups.map((group) => group.key), ["project-empty"]);
  assert.deepEqual(groups[0]?.sessions, []);
  assert.equal(groups[0]?.displayName, "empty-project");
});

test("task statuses use compact accessible indicators", () => {
  assert.deepEqual(taskStatusPresentation("completed"), {
    label: "未读完成",
    tone: "success",
    spinning: false,
  });
  assert.equal(taskStatusPresentation("completed", true), undefined);
  assert.deepEqual(taskStatusPresentation("in_progress"), {
    label: "进行中",
    tone: "progress",
    spinning: true,
  });
  assert.deepEqual(taskStatusPresentation("failed"), {
    label: "失败",
    tone: "error",
    spinning: false,
  });
  assert.equal(taskStatusPresentation("new"), undefined);
  assert.equal(taskStatusPresentation("canceled"), undefined);
});

test("waiting approval and input use a distinct waiting session status", () => {
  assert.deepEqual(taskStatusPresentation("in_progress", false, "waiting_approval"), {
    label: "等待批准", tone: "waiting", spinning: false,
  });
  assert.deepEqual(taskStatusPresentation("in_progress", false, "waiting_input"), {
    label: "等待回答", tone: "waiting", spinning: false,
  });
  assert.equal(taskStatusPresentation("in_progress", false, "running")?.label, "进行中");
});

test("waiting child agents has a distinct non-spinning session status", () => {
  assert.deepEqual(taskStatusPresentation("in_progress", false, "waiting_agents"), {
    label: "等待子任务", tone: "progress", spinning: false,
  });
});

test("sessionTooltipStatusPresentation always returns an explicit status for every session state", () => {
  assert.deepEqual(sessionTooltipStatusPresentation("completed", false), {
    label: "未读完成", tone: "success", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("completed", true), {
    label: "已完成", tone: "success", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "queued"), {
    label: "已排队", tone: "progress", live: true,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "running"), {
    label: "进行中", tone: "progress", live: true,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "finalizing"), {
    label: "正在收尾", tone: "progress", live: true,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "waiting_agents"), {
    label: "等待子任务", tone: "progress", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "waiting_approval"), {
    label: "等待批准", tone: "waiting", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress", false, "waiting_input"), {
    label: "等待回答", tone: "waiting", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("in_progress"), {
    label: "进行中", tone: "progress", live: true,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("failed"), {
    label: "失败", tone: "error", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("canceled"), {
    label: "已取消", tone: "neutral", live: false,
  });
  assert.deepEqual(sessionTooltipStatusPresentation("new"), {
    label: "未开始", tone: "neutral", live: false,
  });
});


test("cancellation targets the executing Run while follow-ups stay queued", () => {
  const running = { ...run("running"), id: "executing" };
  const first = { ...run("queued"), id: "first", createdAt: 2 };
  const second = { ...run("queued"), id: "second", createdAt: 3 };
  assert.equal(findActiveRun([running, first, second])?.id, "executing");
  assert.equal(findActiveRun([first, second])?.id, "first");
  assert.equal(findActiveRun([{ ...running, status: "waiting_agents" }, first])?.id, "executing");
});

test("merges model retry updates by request group and ignores events older than the snapshot", () => {
  const base = snapshot("running", "working");
  const activity = {
    requestGroupId: "group", runId: "run-1", eventId: 20, startedAt: 5, updatedAt: 5, status: "waiting" as const,
    retryIndex: 1, cause: "connection_failed" as const, nextRetryAt: 9,
  };
  const waiting = applyNotification({ ...base, throughEventId: 10 }, { method: "model/retryUpdated", params: { sessionId: session.id, activity } })!;
  assert.deepEqual(waiting.modelRetries, [activity]);
  const requesting = applyNotification(waiting, {
    method: "model/retryUpdated", params: { sessionId: session.id, activity: { ...activity, eventId: 21, status: "requesting", nextRetryAt: null } },
  })!;
  assert.deepEqual(requesting.modelRetries?.map((entry) => entry.status), ["requesting"]);
  const stale = { ...base, throughEventId: 30 };
  assert.equal(applyNotification(stale, { method: "model/retryUpdated", params: { sessionId: session.id, activity } }), stale);
  const unknownRun = applyNotification(base, { method: "model/retryUpdated", params: { sessionId: session.id, activity: { ...activity, runId: "other" } } });
  assert.equal(unknownRun, base);
});
