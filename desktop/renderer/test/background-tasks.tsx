import { createRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { BackgroundTaskList, BackgroundTaskSummary } from "../../shared/background-tasks.js";
import type { Item, Run } from "../src/contracts.js";
import { BackgroundTaskOpener, BackgroundTaskPanel } from "../src/components/BackgroundTasks.js";
import { ShellBackgroundMover } from "../src/components/background-task-opener.js";
import { EnvironmentPopover } from "../src/components/EnvironmentPopover.js";
import { ExecutionFeed } from "../src/components/ExecutionFeed.js";
import "../src/styles.css";
import "./background-tasks.css";

const sessionId = "11111111-1111-1111-1111-111111111111";
const now = Date.now();
const run: Run = { id: "run-2", sessionId, status: "running", modelId: "deepseek-v4-flash", modelStepCount: 2,
  createdAt: now - 600_000, startedAt: now - 600_000, updatedAt: now, waitingFor: "background_tasks" };
const build: BackgroundTaskSummary = { toolCallId: "tool-build", itemId: "item-build", runId: run.id, displayIntent: "构建 macOS 安装包",
  command: "pnpm dist:mac --arm64 && node scripts/verify-dmg.mjs dist/Eidos-0.5.9-arm64.dmg", cwd: ".", transport: "pipe", origin: "auto",
  status: "running", startedAt: now - 462_000, endedAt: null, exitCode: null, leaderExitCode: null, stoppedBy: null, delivery: null,
  outputPreview: "", outputCallId: "call-build" };
const list: BackgroundTaskList = { runningCount: 1, nextCursor: null, waitingRunId: run.id, tasks: [
  build,
  { ...build, toolCallId: "tool-tests", itemId: "item-tests", displayIntent: "运行受影响的桌面测试", command: "pnpm test:affected",
    status: "succeeded", startedAt: now - 300_000, endedAt: now - 188_000, exitCode: 0, delivery: "notice", origin: "explicit",
    outputPreview: " Test Files  41 passed (41)\n      Tests  148 passed (148)" },
  { ...build, toolCallId: "tool-lint", itemId: "item-lint", runId: "run-1", displayIntent: null, command: "uv run --locked ruff check runtime",
    status: "failed", startedAt: now - 3_600_000, endedAt: now - 3_540_000, exitCode: 1, delivery: "poll", origin: "auto",
    outputPreview: "runtime/eidos_runtime/runtime/engine.py:12:1: F401 unused import" },
  { ...build, toolCallId: "tool-dev", itemId: "item-dev", runId: "run-1", displayIntent: "启动预览服务", command: "pnpm dev --port 5173",
    status: "stopped", stoppedBy: "user", startedAt: now - 7_200_000, endedAt: now - 6_000_000, delivery: "notice", origin: "promoted",
    outputPreview: "ready in 412 ms" },
] };
const items: Item[] = [
  { id: "user", sessionId, runId: run.id, ordinal: 0, kind: "user_message", status: "completed", createdAt: now - 600_000, content: "打一个 arm64 安装包并校验" },
  { id: "item-build", sessionId, runId: run.id, ordinal: 1, kind: "command_execution", status: "completed", createdAt: now - 462_000,
    content: "vite v7.1.4 building for production...\n✓ 1312 modules transformed.\n  • electron-builder  version=26.0.12\n  • packaging       platform=darwin arch=arm64\n",
    toolCall: { id: "tool-build", itemId: "item-build", modelStepIndex: 1, batchOrder: 0, providerCallId: "call-build", toolName: "run_shell",
      status: "completed", startedAt: now - 462_000, displayIntent: "构建 macOS 安装包",
      argumentsJson: JSON.stringify({ command: build.command }),
      resultJson: JSON.stringify({ outcome: "success", code: "shell_running", summary: "running",
        data: { sessionId: "shell-1", executionStatus: "running", background: "auto", stdout: "", stderr: "" } }) } },
  { id: "answer", sessionId, runId: run.id, ordinal: 2, kind: "assistant_message", status: "completed", createdAt: now - 455_000,
    content: "安装包正在后台构建。构建结束后我会继续校验 DMG。" },
];
// A command the Run still waits for in the foreground.
const foreground: Item = { id: "item-test", sessionId, runId: "run-3", ordinal: 1, kind: "command_execution", status: "in_progress",
  createdAt: now - 40_000, content: " RUN  v4.1.10\n ✓ ExecutionFeed.behavior.test.tsx (96 tests)\n",
  toolCall: { id: "tool-test", itemId: "item-test", modelStepIndex: 1, batchOrder: 0, providerCallId: "call-test", toolName: "run_shell",
    status: "running", startedAt: now - 40_000, displayIntent: "运行桌面端测试", argumentsJson: JSON.stringify({ command: "pnpm test:desktop" }) } };
const foregroundRun: Run = { ...run, id: "run-3", waitingFor: undefined, createdAt: now - 50_000 };
const noop = () => {};
window.eidosRuntime = { onNotification: () => noop, listModels: async () => ({ models: [] }) } as unknown as typeof window.eidosRuntime;
type View = "list" | "detail" | "finished";
declare global { interface Window { backgroundTaskTest: { show: (value: View) => void } } }

function Preview() {
  const [view, setView] = useState<View>("list");
  const [taskId, setTaskId] = useState<string>();
  window.backgroundTaskTest = { show: (value) => { setView(value); setTaskId(value === "detail" ? "tool-build" : value === "finished" ? "tool-tests" : undefined); } };
  const open = (toolCallId?: string) => { setTaskId(toolCallId); setView(toolCallId ? "detail" : "list"); };
  return <main className="background-preview">
    <section className="background-preview__session">
      <div className="background-preview__header">
        <EnvironmentPopover popoverRef={createRef()} open={view === "list"} onToggle={noop} pendingAgentApprovals={0}
          outputArtifacts={[]} outputLoading={false} plans={[]} onOpenPlan={noop} agents={[]} agentApprovalCounts={{}}
          onOpenAgent={noop} backgroundTasks={list.tasks} onOpenBackgroundTask={open} hasGit={false} isLocal branch="main"
          compareRef="HEAD" additions={0} deletions={0} conflictCount={0} handoffDisabled={false} handoffBusy={false}
          onHandoff={noop} onOpenReview={noop} onOpenGitWorkflow={noop} />
      </div>
      <BackgroundTaskOpener.Provider value={open}>
        <ShellBackgroundMover.Provider value={async () => undefined}>
          <ExecutionFeed items={[...items, foreground]} runs={[run, foregroundRun]} approvals={[]} />
        </ShellBackgroundMover.Provider>
      </BackgroundTaskOpener.Provider>
    </section>
    <aside className="background-preview__dock">
      <BackgroundTaskPanel list={list} error="" taskId={taskId} latestRunId={run.id} items={items} stopping={undefined}
        onOpen={(task) => open(task.toolCallId)} onBack={() => open()} onStop={noop} onLocate={noop} />
    </aside>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
