import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BackgroundTaskList, BackgroundTaskSummary } from "../../../shared/background-tasks.js";
import type { QueuedMessage } from "../../../shared/queued-runs.js";
import type { RuntimeNotification } from "../contracts.js";
import { BackgroundTaskPanel, useBackgroundTasks } from "./BackgroundTasks.js";
import { EnvironmentPopover, type EnvironmentPopoverProps } from "./EnvironmentPopover.js";
import { QueuedMessages } from "./QueuedMessages.js";

function task(overrides: Partial<BackgroundTaskSummary> = {}): BackgroundTaskSummary {
  return {
    toolCallId: "tool-build",
    itemId: "item-build",
    runId: "run-2",
    displayIntent: "构建 macOS 安装包",
    command: "pnpm dist:mac",
    cwd: ".",
    transport: "pipe",
    origin: "auto",
    status: "running",
    startedAt: Date.now() - 125_000,
    endedAt: null,
    exitCode: null,
    leaderExitCode: null,
    stoppedBy: null,
    delivery: null,
    outputPreview: "building…",
    outputCallId: "call-build",
    ...overrides,
  };
}

const finished = task({
  toolCallId: "tool-tests", itemId: "item-tests", runId: "run-1", displayIntent: null,
  command: "pnpm test:affected", status: "failed", exitCode: 1, startedAt: 1_000, endedAt: 61_000,
  delivery: "notice", outputPreview: "1 failed", origin: "explicit",
});

afterEach(() => cleanup());

describe("background task panel", () => {
  function show(list: BackgroundTaskList, props: Partial<Parameters<typeof BackgroundTaskPanel>[0]> = {}) {
    const handlers = { onOpen: vi.fn(), onBack: vi.fn(), onStop: vi.fn() };
    render(<BackgroundTaskPanel list={list} error="" taskId={undefined} latestRunId="run-2" items={[]}
      stopping={undefined} {...handlers} {...props} />);
    return handlers;
  }

  it("groups running and earlier commands and filters them", () => {
    const handlers = show({ tasks: [task(), finished], runningCount: 1, nextCursor: null, waitingRunId: "run-2" });
    const current = screen.getByRole("region", { name: "本轮" });
    expect(within(current).getByText("构建 macOS 安装包")).toBeInTheDocument();
    expect(within(current).getByText("运行中")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "更早" })).getByText("退出码 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "运行中 (1)" }));
    expect(screen.queryByRole("region", { name: "更早" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "已完成 (1)" }));
    expect(screen.queryByRole("region", { name: "本轮" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("listitem", { name: /pnpm test:affected/ }));
    expect(handlers.onOpen).toHaveBeenCalledWith(finished);
  });

  it("shows a running command in a command box with live output and stops it", () => {
    const handlers = show({ tasks: [task()], runningCount: 1, nextCursor: null, waitingRunId: null }, {
      taskId: "tool-build",
      items: [{ id: "item-build", sessionId: "s", runId: "run-2", kind: "command_execution", status: "completed",
        ordinal: 2, content: "step 3/4 bundling", createdAt: 1 } as never],
    });
    expect(screen.getByText("step 3/4 bundling")).toBeInTheDocument();
    expect(screen.getByLabelText("命令")).toHaveTextContent("pnpm dist:mac");
    // Only duration and result remain beside the command and its output.
    for (const label of ["目录", "开始", "模型", "来源"]) expect(screen.queryByText(label)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在对话中定位" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(handlers.onStop).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "tool-build" }));
    fireEvent.click(screen.getByRole("button", { name: "返回后台任务列表" }));
    expect(handlers.onBack).toHaveBeenCalled();
  });

  it("shows a finished command without a stop button", () => {
    show({ tasks: [finished], runningCount: 0, nextCursor: null, waitingRunId: null }, { taskId: "tool-tests" });
    expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument();
    expect(screen.getByText("退出码 1")).toBeInTheDocument();
    expect(screen.getByText("1 failed")).toBeInTheDocument();
    expect(screen.getByText("1m00s")).toBeInTheDocument();
  });
});

describe("background task state", () => {
  let notify: (notice: RuntimeNotification) => void;
  let current: BackgroundTaskList;

  beforeEach(() => {
    current = { tasks: [task()], runningCount: 1, nextCursor: null, waitingRunId: "run-2" };
    window.eidosRuntime = {
      readBackgroundTasks: vi.fn(async () => current),
      stopBackgroundTask: vi.fn(async () => task({ status: "stopped", stoppedBy: "user", endedAt: Date.now() })),
      onNotification: vi.fn((callback) => { notify = callback; return () => {}; }),
    } as unknown as typeof window.eidosRuntime;
  });

  function Probe() {
    const state = useBackgroundTasks("s", true);
    return (
      <div>
        <span>{state.list?.tasks.map((entry) => entry.status).join(",")}</span>
        {state.list?.tasks[0] && <button type="button" onClick={() => void state.stop(state.list!.tasks[0]!)}>stop</button>}
      </div>
    );
  }

  it("reloads on changes of its Session and applies a stop result", async () => {
    render(<Probe />);
    expect(await screen.findByText("running")).toBeInTheDocument();
    current = { tasks: [task({ status: "succeeded", endedAt: Date.now() })], runningCount: 0, nextCursor: null, waitingRunId: null };
    act(() => notify({ method: "backgroundTask/changed", params: { sessionId: "other", runId: "r", toolCallId: "t" } }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByText("running")).toBeInTheDocument();
    act(() => notify({ method: "backgroundTask/changed", params: { sessionId: "s", runId: "run-2", toolCallId: "tool-build" } }));
    expect(await screen.findByText("succeeded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "stop" }));
    expect(await screen.findByText("stopped")).toBeInTheDocument();
    expect(window.eidosRuntime.stopBackgroundTask).toHaveBeenCalledWith("run-2", "tool-build");
  });
});

describe("environment popover background tasks", () => {
  function renderPopover(overrides: Partial<EnvironmentPopoverProps> = {}) {
    const props: EnvironmentPopoverProps = {
      popoverRef: createRef<HTMLDetailsElement>(), open: true, onToggle: vi.fn(), pendingAgentApprovals: 0,
      outputArtifacts: [], outputLoading: false, plans: [], onOpenPlan: vi.fn(), agents: [], agentApprovalCounts: {},
      onOpenAgent: vi.fn(), hasGit: false, isLocal: true, branch: "main", head: "1234567890abcdef", compareRef: "HEAD",
      additions: 0, deletions: 0, conflictCount: 0, handoffDisabled: false, handoffBusy: false, onHandoff: vi.fn(),
      onOpenReview: vi.fn(), onOpenGitWorkflow: vi.fn(), ...overrides,
    };
    return render(<EnvironmentPopover {...props} />);
  }

  it("lists running commands and the two latest finished ones", () => {
    const onOpenBackgroundTask = vi.fn();
    const older = [1, 2, 3].map((index) => task({ toolCallId: `done-${index}`, displayIntent: `完成 ${index}`, status: "succeeded", endedAt: 2_000 }));
    renderPopover({ backgroundTasks: [task(), ...older], onOpenBackgroundTask });
    const section = screen.getByRole("region", { name: "后台任务" });
    expect(within(section).getAllByRole("listitem")).toHaveLength(3);
    expect(within(section).queryByText("完成 3")).not.toBeInTheDocument();
    fireEvent.click(within(section).getByRole("listitem", { name: /构建 macOS 安装包/ }));
    expect(onOpenBackgroundTask).toHaveBeenCalledWith("tool-build");
  });

  it("hides the section without background commands", () => {
    renderPopover({ backgroundTasks: [], onOpenBackgroundTask: vi.fn() });
    expect(screen.queryByRole("region", { name: "后台任务" })).not.toBeInTheDocument();
  });
});

describe("messages during a background wait", () => {
  const message: QueuedMessage = { sessionId: "s", runId: "queued-1", userInput: "顺便检查文档", references: [] };

  beforeEach(() => {
    let rows = [message];
    window.eidosRuntime = {
      listQueuedRuns: vi.fn(async () => ({ items: rows })),
      onNotification: vi.fn(() => () => {}),
      steerQueuedRun: vi.fn(async (request) => {
        rows = [];
        return { change: { kind: "steered", sessionId: "s", runId: request.runId, targetRunId: request.targetRunId, itemId: "steer" } };
      }),
    } as unknown as typeof window.eidosRuntime;
  });

  it("steers the waiting Run with the next message at once", async () => {
    const onChanged = vi.fn();
    render(<QueuedMessages sessionId="s" ready activeRunId="run-2" autoSteerRunId="run-2" onChanged={onChanged} onRefresh={vi.fn()} />);
    await waitFor(() => expect(window.eidosRuntime.steerQueuedRun).toHaveBeenCalledWith(expect.objectContaining({
      runId: "queued-1", targetRunId: "run-2", expectedUserInput: "顺便检查文档",
    })));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ kind: "steered" })));
    expect(window.eidosRuntime.steerQueuedRun).toHaveBeenCalledTimes(1);
  });

  it("keeps messages queued while the Run is not waiting", async () => {
    render(<QueuedMessages sessionId="s" ready activeRunId="run-2" onChanged={vi.fn()} onRefresh={vi.fn()} />);
    expect(await screen.findByText("顺便检查文档")).toBeInTheDocument();
    expect(window.eidosRuntime.steerQueuedRun).not.toHaveBeenCalled();
  });
});
