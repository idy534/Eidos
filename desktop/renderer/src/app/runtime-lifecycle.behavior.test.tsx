import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { App } from "../App.js";
import type { EidosRuntimeAPI, Project, RuntimeStatus, Session, SessionSnapshot } from "../contracts.js";

const mockReadyStatus: RuntimeStatus = {
  state: "ready",
  protocolVersion: 1,
  runtimeVersion: "0.3.0",
  runShell: true,
  modelConfigured: true,
  storageHealth: { state: "ready" },
};

const mockHealthOnlyStatus: RuntimeStatus = {
  state: "ready",
  protocolVersion: 1,
  runtimeVersion: "0.3.0",
  runShell: true,
  modelConfigured: true,
  storageHealth: { state: "health_only", code: "READ_ONLY_STORAGE" },
};
const startupSession: Session = {
  id: "startup-session",
  title: "Startup session",
  workspaceRoot: "/workspace/startup",
  taskStatus: "new",
  createdAt: 1,
  updatedAt: 1,
};
const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");

describe("App & Runtime Lifecycle behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
    if (runtimeDescriptor) Object.defineProperty(window, "eidosRuntime", runtimeDescriptor);
    else delete (window as Partial<Window>).eidosRuntime;
  });

  function setupMockRuntime(overrides: Partial<EidosRuntimeAPI> = {}) {
    let statusListener: ((status: RuntimeStatus) => void) | undefined;
    const unsubSpy = vi.fn();
    const onStatusSpy = vi.fn().mockImplementation((cb) => {
      statusListener = cb;
      return unsubSpy;
    });
    const getStatusSpy = vi.fn().mockResolvedValue(mockReadyStatus);

    const api: Partial<EidosRuntimeAPI> = {
      getStatus: getStatusSpy,
      getHealth: vi.fn().mockResolvedValue({ state: "ready" }),
      restartRuntime: vi.fn().mockResolvedValue(mockReadyStatus),
      onStatus: onStatusSpy,
      onShortcut: vi.fn().mockReturnValue(() => {}),
      onNotification: vi.fn().mockReturnValue(() => {}),
      onApprovalRequest: vi.fn().mockReturnValue(() => {}),
      listProjects: vi.fn().mockResolvedValue({ items: [] }),
      listSessions: vi.fn().mockResolvedValue({ items: [] }),
      deleteProject: vi.fn().mockResolvedValue({ deletedProjectId: "project-1" }),
      listModels: vi.fn().mockResolvedValue({
        defaultModelId: "deepseek-v4-flash",
        models: [{
          id: "deepseek-v4-flash", name: "DeepSeek-V4 Flash", vendor: "DeepSeek",
          provider: "deepseek", url: "https://api.deepseek.com/chat/completions",
          supportsToolCall: true, supportsImages: false, supportsReasoning: true,
          reasoning: { defaultSelection: "high", selections: ["high", "max"] },
        }],
      }),
      listPendingApprovals: vi.fn().mockResolvedValue([]),
      readExtensions: vi.fn().mockResolvedValue({ plugins: [], skills: [], servers: [], throughEventId: 0 }),
      readExtensionEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0 }),
      createTerminal: vi.fn().mockResolvedValue({ terminalId: "terminal-1", sessionId: "startup-session" }),
      writeTerminal: vi.fn().mockResolvedValue(undefined),
      resizeTerminal: vi.fn().mockResolvedValue(undefined),
      closeTerminal: vi.fn().mockResolvedValue(undefined),
      onTerminalData: vi.fn().mockReturnValue(() => {}),
      onTerminalExit: vi.fn().mockReturnValue(() => {}),
      readPlanning: vi.fn().mockResolvedValue({ plans: [], questions: [] }),
      answerUserInput: vi.fn().mockResolvedValue(undefined),
      readPlan: vi.fn().mockResolvedValue(undefined),
      editPlan: vi.fn().mockResolvedValue(undefined),
      openPlan: vi.fn().mockResolvedValue(undefined),
      readBrowserAgentStatus: vi.fn().mockResolvedValue({
        chromeInstalled: true, running: false, pluginInstalled: false, pluginEnabled: false, resource: "unavailable", granted: false,
      }),
      ...overrides,
    };
    (window as unknown as { eidosRuntime: EidosRuntimeAPI }).eidosRuntime = api as EidosRuntimeAPI;

    return {
      api,
      getStatusSpy,
      onStatusSpy,
      unsubSpy,
      emitStatus: (s: RuntimeStatus) => {
        if (statusListener) statusListener(s);
      },
    };
  }

  it("getStatus() called once, onStatus() subscribed once, unsubscribed on unmount", async () => {
    const { getStatusSpy, onStatusSpy, unsubSpy } = setupMockRuntime();

    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(getStatusSpy).toHaveBeenCalledTimes(1);
      expect(onStatusSpy).toHaveBeenCalledTimes(1);
    });

    expect(unsubSpy).not.toHaveBeenCalled();

    unmount();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });

  it("starting renders RuntimeGate with status role", () => {
    setupMockRuntime({
      getStatus: vi.fn().mockReturnValue(Promise.withResolvers<RuntimeStatus>().promise),
    });

    const { container } = render(<App />);

    const gate = container.querySelector(".runtime-gate");
    expect(gate).toBeInTheDocument();
    expect(gate).toHaveAttribute("role", "status");
    expect(gate).toHaveTextContent("正在启动");
  });

  it("error state renders alert role in RuntimeGate", async () => {
    setupMockRuntime({
      getStatus: vi.fn().mockResolvedValue({ state: "error", message: "Failed to bind runtime port" }),
    });

    const { container } = render(<App />);

    await waitFor(() => {
      const gate = container.querySelector(".runtime-gate");
      expect(gate).toBeInTheDocument();
      expect(gate).toHaveAttribute("role", "alert");
      expect(gate).toHaveTextContent("启动失败");
    });
  });

  it("offers a Runtime restart action after an unexpected exit", async () => {
    const restartRuntime = vi.fn().mockResolvedValue(mockReadyStatus);
    setupMockRuntime({
      getStatus: vi.fn().mockResolvedValue({ state: "error", message: "Runtime exited unexpectedly" }),
      restartRuntime,
    });

    const { container } = render(<App />);

    const restart = await screen.findByRole("button", { name: "重新启动 Runtime" });
    fireEvent.click(restart);

    await waitFor(() => expect(restartRuntime).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText("启动失败")).not.toBeInTheDocument());
    expect(container.querySelector(".workbench")).toBeInTheDocument();
  });

  it("ready state renders AppShell workbench", async () => {
    setupMockRuntime();
    const { container } = render(<App />);

    await waitFor(() => {
      const workbench = container.querySelector(".workspace");
      expect(workbench).toBeInTheDocument();
    });
  });

  it("keeps loaded sessions selectable before a session snapshot is selected", async () => {
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [startupSession] }),
    });

    render(<App />);

    const sessionButton = await screen.findByRole("button", { name: startupSession.title });
    expect(sessionButton).toBeEnabled();
  });

  it("shows workspace tools for a projectless session", async () => {
    const projectlessSession: Session = {
      ...startupSession,
      id: "projectless-session",
      title: "Projectless conversation",
      taskStatus: "in_progress",
      projectless: true,
      workspaceRoot: "/private/projectless-session",
    };
    const projectlessSnapshot: SessionSnapshot = {
      session: projectlessSession,
      runs: [],
      items: [],
      stepResolutions: [],
      throughEventId: 0,
    };
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [projectlessSession] }),
      readSession: vi.fn().mockResolvedValue(projectlessSnapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
    });

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: new RegExp(projectlessSession.title) }));
    await screen.findByRole("textbox", { name: "告诉 Eidos 要做什么" });
    expect(screen.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开工作区工具" })).toBeInTheDocument();
    expect(screen.queryByLabelText("会话上下文")).not.toBeInTheDocument();
  });

  it("opens a child from environment information in the workspace dock", async () => {
    const snapshot: SessionSnapshot = {
      session: startupSession, runs: [], items: [], stepResolutions: [], throughEventId: 0,
    };
    const childSnapshot: SessionSnapshot = {
      ...snapshot, session: { ...startupSession, id: "child-session" },
    };
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [startupSession] }),
      readSession: vi.fn().mockImplementation(async (id: string) => id === "child-session" ? childSnapshot : snapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
      readAgents: vi.fn().mockResolvedValue({ agents: [{
        id: "child-1", taskName: "inspect-runtime", role: "explorer", parentRunId: "parent-run",
        sessionId: "child-session", runId: "child-run", status: "running", task: "Inspect runtime", createdAt: 1,
      }], messages: [], parentRunId: "parent-run" }),
    });

    const { container } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(startupSession.title!) }));
    expect(await screen.findByRole("button", { name: "环境信息" })).toBeInTheDocument();
    expect(container.querySelector(".workspace-main .agent-workspace")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const environment = await screen.findByRole("region", { name: "环境信息预览" });
    expect(within(environment).queryByText("本地")).not.toBeInTheDocument();
    fireEvent.click(await within(environment).findByRole("button", { name: /inspect-runtime/ }));

    expect(await screen.findByRole("complementary", { name: "工作区工具" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "inspect-runtime" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "智能体工作区" })).toHaveTextContent("Inspect runtime");
    expect(screen.getByRole("textbox", { name: "告诉 Eidos 要做什么" })).toBeInTheDocument();
  });

  it("shows a child approval on the environment entry while the dock is closed", async () => {
    const snapshot: SessionSnapshot = {
      session: startupSession, runs: [], items: [], stepResolutions: [], throughEventId: 0,
    };
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [startupSession] }),
      readSession: vi.fn().mockResolvedValue(snapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
      listPendingApprovals: vi.fn().mockResolvedValue([{
        id: "approval-1", sessionId: "child-session", runId: "child-run", itemId: "item",
        toolCallId: "tool", summary: "执行测试命令", kind: "command_execution",
        command: "go test ./...", cwd: "/workspace", networkEnabled: false, timeoutSeconds: 30,
      }]),
      readAgents: vi.fn().mockResolvedValue({ agents: [{
        id: "child-1", taskName: "fix-tests", role: "worker", parentRunId: "parent-run",
        sessionId: "child-session", runId: "child-run", status: "waiting_approval",
        task: "Run the tests", createdAt: 1,
      }], messages: [], parentRunId: "parent-run" }),
    });

    const { container } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(startupSession.title!) }));
    const environmentButton = await screen.findByRole("button", { name: /环境信息，1 条子任务待审批/ });
    expect(environmentButton).toHaveTextContent("1");
    expect(container.querySelector(".workspace-main .agent-workspace")).not.toBeInTheDocument();
    fireEvent.click(environmentButton);
    const environment = await screen.findByRole("region", { name: "环境信息预览" });
    fireEvent.click(within(environment).getByRole("button", { name: /fix-tests.*待审批 1/ }));
    expect(await screen.findByRole("tab", { name: "fix-tests" })).toHaveAttribute("aria-selected", "true");
  });

  it("opens project tools while keeping the conversation mounted", async () => {
    const switchSessionGitBranch = vi.fn().mockResolvedValue({ branch: "main" });
    const project: Project = {
      id: "project-git",
      name: "worktree-test",
      workspaceRoot: "/workspace/worktree-test",
      gitAvailable: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      ...startupSession,
      id: "git-session",
      title: "Review Alpha",
      taskStatus: "in_progress",
      workspaceRoot: project.workspaceRoot,
      executionMode: "local",
      project,
    };
    const session2: Session = {
      ...session,
      id: "git-session-2",
      title: "Review Beta",
    };
    const snapshot: SessionSnapshot = {
      session,
      runs: [],
      items: [],
      stepResolutions: [],
      throughEventId: 0,
    };
    const snapshot2: SessionSnapshot = {
      ...snapshot,
      session: session2,
    };
    setupMockRuntime({
      listProjects: vi.fn().mockResolvedValue({ items: [project] }),
      listSessions: vi.fn().mockResolvedValue({ items: [session, session2] }),
      readSession: vi.fn().mockImplementation(async (id: string) => id === "git-session-2" ? snapshot2 : snapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
      readSessionGitStatus: vi.fn().mockResolvedValue({
        worktreeId: null,
        branch: "feature/review",
        head: "b".repeat(40),
        baseRef: null,
        baseCommit: null,
        dirty: true,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        conflictCount: 0,
        stagedFiles: [],
        unstagedFiles: ["README.md"],
        untrackedFiles: [],
        conflictFiles: [],
        observedAt: 1,
      }),
      readSessionGitDiff: vi.fn().mockResolvedValue({
        scope: "baseline",
        compareRef: "origin/main",
        baseCommit: "a".repeat(40),
        head: "b".repeat(40),
        dirty: true,
        changedFiles: ["README.md"],
        unifiedDiff: "diff --git a/README.md b/README.md\n",
        diffHash: "summary-hash",
        truncated: false,
        additions: 1,
        deletions: 0,
        statsIncomplete: false,
        fileStats: [{ path: "README.md", additions: 1, deletions: 0, statsIncomplete: false }],
        observedAt: 1,
      }),
      readProjectGitContext: vi.fn().mockResolvedValue({
        gitAvailable: true,
        currentBranch: "feature/review",
        head: "b".repeat(40),
        branches: ["feature/review", "main"],
        dirty: true,
        changedFileCount: 1,
      }),
      listReviewComments: vi.fn().mockResolvedValue([]),
      switchSessionGitBranch,
      readSessionGitRemoteStatus: vi.fn().mockResolvedValue({
        branch: "feature/review",
        remotes: [{ name: "origin" }],
        upstream: { remote: "origin", branch: "main" },
        ahead: 1,
        behind: 0,
      }),
    });

    const { container, unmount } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(session.title!) }));

    expect(await screen.findByRole("button", { name: "环境信息" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开工作区工具" })).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".workspace-body")).toHaveClass("workspace-body--session-centered");
    expect(screen.queryByRole("button", { name: "对话" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "告诉 Eidos 要做什么" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开工作区工具" }));

    expect(await screen.findByRole("complementary", { name: "工作区工具" })).toBeInTheDocument();
    const dockHeader = container.querySelector(".workspace-dock__header");
    expect(container.querySelector(".workspace-body__actions")).not.toBeInTheDocument();
    const environmentButton = screen.getByRole("button", { name: "环境信息" });
    expect(container.querySelector(".session-header")).toContainElement(environmentButton);
    expect(dockHeader).not.toContainElement(environmentButton);
    expect(dockHeader).toContainElement(screen.getByRole("button", { name: "关闭工作区工具" }));
    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    expect(screen.getByRole("menu", { name: "添加窗口" })).toBeVisible();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("tab", { name: "终端 1" })).not.toBeInTheDocument();
    expect(screen.getByText("打开工作区").closest("[role=status]")).toHaveTextContent("打开工作区");
    expect(screen.getByRole("button", { name: "审查" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "告诉 Eidos 要做什么" })).toBeInTheDocument();
    expect(container.querySelector(".workspace-main")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "关闭工作区工具" })).toHaveLength(1);
    const dockResizeHandle = screen.getByRole("separator", { name: "调整工作区宽度" });
    fireEvent.keyDown(dockResizeHandle, { key: "ArrowLeft" });
    expect(container.querySelector(".workspace-body")?.getAttribute("style"))
      .toContain("--workspace-dock-width");

    fireEvent.click(screen.getByRole("button", { name: "终端" }));
    expect(screen.getByRole("tab", { name: "终端 1" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "展开工作区" }));
    expect(container.querySelector(".workspace-body")).toHaveClass("workspace-body--expanded");
    expect(container.querySelector(".workspace-main-column")).toHaveClass("workspace-main-column--hidden");
    expect(dockHeader).not.toContainElement(screen.getByRole("button", { name: "环境信息" }));

    fireEvent.click(screen.getByRole("button", { name: "收缩工作区" }));
    expect(container.querySelector(".workspace-body")).not.toHaveClass("workspace-body--expanded");

    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("region", { name: "环境信息预览" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const reopenedEnvironment = screen.getByRole("region", { name: "环境信息预览" });
    expect(within(reopenedEnvironment).queryByText("›")).not.toBeInTheDocument();
    expect(within(reopenedEnvironment).getByText("本地")).toBeInTheDocument();
    fireEvent.click(within(reopenedEnvironment).getByRole("button", { name: "更改工作环境" }));
    const environmentDialog = await screen.findByRole("dialog", { name: "更改工作环境" });
    fireEvent.click(within(environmentDialog).getByRole("radio", { name: /^本地/ }));
    fireEvent.change(within(environmentDialog).getByRole("combobox", { name: "本地分支" }), {
      target: { value: "main" },
    });
    fireEvent.click(within(environmentDialog).getByRole("button", { name: "切换到 main" }));
    await waitFor(() => expect(switchSessionGitBranch).toHaveBeenCalledWith(
      session.id,
      "main",
      expect.any(String),
    ));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "更改工作环境" })).not.toBeInTheDocument());
    fireEvent.click(within(reopenedEnvironment).getByRole("button", { name: "提交或推送" }));
    const workflowDialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(workflowDialog).toBeInTheDocument();
    // 浮于整个窗口之上：经 Portal 挂到 body，不在右侧 workspace-drawer 内。
    expect(workflowDialog.closest(".modal-backdrop")?.parentElement).toBe(document.body);
    expect(container.querySelector(".workspace-drawer")?.contains(workflowDialog)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭提交和推送" }));
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const envForReview = screen.getByRole("region", { name: "环境信息预览" });
    expect(within(envForReview).getByRole("button", { name: /变更/ })).toBeInTheDocument();
    fireEvent.click(within(envForReview).getByRole("button", { name: /变更/ }));
    expect(await screen.findByRole("tab", { name: "审查" })).toHaveAttribute("aria-selected", "true");

    // 关闭右侧工作区后，环境信息仍能直开全窗口弹窗，不需要打开 Dock。
    fireEvent.click(screen.getByRole("button", { name: "关闭工作区工具" }));
    expect(screen.getByRole("button", { name: "打开工作区工具" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const envWhenDockClosed = screen.getByRole("region", { name: "环境信息预览" });
    fireEvent.click(within(envWhenDockClosed).getByRole("button", { name: "提交或推送" }));
    const globalDialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(globalDialog.closest(".modal-backdrop")?.parentElement).toBe(document.body);
    expect(screen.getByRole("button", { name: "打开工作区工具" })).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".workspace-body")).toHaveClass("workspace-body--session-centered");
    fireEvent.click(screen.getByRole("button", { name: "关闭提交和推送" }));
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();

    // 切换 session 时，之前已关闭的“提交和推送”弹窗不会再次弹出
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(session2.title!) }));
    expect(await screen.findByRole("heading", { name: session2.title! })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
    unmount();
  });

  it("does not show local environment row for non-git projects in environment information", async () => {
    const nonGitProject: Project = {
      id: "project-non-git",
      name: "non-git-test",
      workspaceRoot: "/workspace/non-git-test",
      gitAvailable: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      ...startupSession,
      id: "non-git-session",
      title: "Non-git session",
      taskStatus: "in_progress",
      workspaceRoot: nonGitProject.workspaceRoot,
      executionMode: "local",
      project: nonGitProject,
    };
    const snapshot: SessionSnapshot = {
      session,
      runs: [],
      items: [],
      stepResolutions: [],
      throughEventId: 0,
    };
    setupMockRuntime({
      listProjects: vi.fn().mockResolvedValue({ items: [nonGitProject] }),
      listSessions: vi.fn().mockResolvedValue({ items: [session] }),
      readSession: vi.fn().mockResolvedValue(snapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(session.title!) }));

    expect(await screen.findByRole("button", { name: "环境信息" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const environment = await screen.findByRole("region", { name: "环境信息预览" });
    expect(within(environment).queryByText("本地")).not.toBeInTheDocument();
    expect(within(environment).queryByRole("button", { name: "更改工作环境" })).not.toBeInTheDocument();
  });

  it("does not show project folders section in environment information even with multiple roots", async () => {
    const multiRootProject: Project = {
      id: "project-multi-root",
      name: "multi-root-test",
      workspaceRoot: "/workspace/root1",
      gitAvailable: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const session: Session = {
      ...startupSession,
      id: "multi-root-session",
      title: "Multi root session",
      taskStatus: "in_progress",
      workspaceRoot: "/workspace/root1",
      roots: [
        { id: "root-1", path: "/workspace/root1", shared: false, primary: true },
        { id: "root-2", path: "/workspace/root2", shared: false, primary: false },
      ],
      executionMode: "local",
      project: multiRootProject,
    };
    const snapshot: SessionSnapshot = {
      session,
      runs: [],
      items: [],
      stepResolutions: [],
      throughEventId: 0,
    };
    setupMockRuntime({
      listProjects: vi.fn().mockResolvedValue({ items: [multiRootProject] }),
      listSessions: vi.fn().mockResolvedValue({ items: [session] }),
      readSession: vi.fn().mockResolvedValue(snapshot),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(session.title!) }));

    expect(await screen.findByRole("button", { name: "环境信息" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境信息" }));
    const environment = await screen.findByRole("region", { name: "环境信息预览" });
    expect(within(environment).queryByText("项目文件夹")).not.toBeInTheDocument();
    expect(within(environment).queryByText("/workspace/root1")).not.toBeInTheDocument();
    expect(within(environment).queryByText(/Checkpoint 只保存主仓库/)).not.toBeInTheDocument();
  });

  it("health-only state remains in ready application and presents read-only warning", async () => {
    setupMockRuntime({
      getStatus: vi.fn().mockResolvedValue(mockHealthOnlyStatus),
    });

    const { container } = render(<App />);

    await waitFor(() => {
      const workbench = container.querySelector(".workspace");
      expect(workbench).toBeInTheDocument();
      expect(container).toHaveTextContent("存储处于只读健康模式");
    });
  });

  it("locks window scroll to (0, 0) upon any window scroll event", async () => {
    const scrollToSpy = vi.fn();
    window.scrollTo = scrollToSpy;
    setupMockRuntime();

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Agent 工作区" })).toBeInTheDocument();
    });

    Object.defineProperty(window, "scrollY", { value: 16, configurable: true });
    fireEvent.scroll(window);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
  });

  it("keeps AppShell mounted with a recovery banner when Runtime crashes after initial ready", async () => {
    const restartRuntime = vi.fn().mockResolvedValue(mockReadyStatus);
    const { emitStatus } = setupMockRuntime({ restartRuntime });

    const { container } = render(<App />);
    await waitFor(() => {
      expect(container.querySelector(".workspace")).toBeInTheDocument();
    });

    await act(async () => {
      emitStatus({ state: "error", message: "Runtime exited unexpectedly (code 1)." });
    });

    // AppShell stays mounted instead of unmounting back to full-screen RuntimeGate.
    expect(container.querySelector(".workspace")).toBeInTheDocument();
    expect(container.querySelector(".runtime-gate")).not.toBeInTheDocument();
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(/Runtime 异常中断/);

    fireEvent.click(within(banner).getByRole("button", { name: "重新启动 Runtime" }));
    await waitFor(() => expect(restartRuntime).toHaveBeenCalledOnce());
  });

  it("automatically reopens the persisted last active session on startup", async () => {
    window.localStorage.setItem("eidos.lastActiveSessionId", startupSession.id);
    const snapshot: SessionSnapshot = {
      session: startupSession,
      runs: [],
      items: [],
      stepResolutions: [],
      throughEventId: 0,
    };
    const readSession = vi.fn().mockResolvedValue(snapshot);
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [startupSession] }),
      readSession,
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
    });

    render(<App />);
    await waitFor(() => expect(readSession).toHaveBeenCalledWith(startupSession.id));
  });

  it("reads the assistant's name again once Runtime is ready", async () => {
    const readPersonalization = vi.fn()
      .mockRejectedValueOnce(new Error("not ready"))
      .mockResolvedValue({ revision: 1, preferences: { assistantName: "阿福" } });
    const { emitStatus } = setupMockRuntime({
      getStatus: vi.fn().mockResolvedValue({ ...mockReadyStatus, storageHealth: { state: "recovering" } }),
      readPersonalization, savePersonalization: vi.fn(),
    });
    render(<App />);
    await waitFor(() => expect(readPersonalization).toHaveBeenCalledOnce());
    expect(screen.queryByText("阿福")).toBeNull();
    act(() => emitStatus(mockReadyStatus));
    expect(await screen.findByText("阿福")).toBeInTheDocument();
  });

  it("removes the assistant's sessions from the sidebar after a reset and keeps Cmd+F off its page", async () => {
    const own: Session = { ...startupSession, id: "own-session", title: "写周报", projectless: true, taskStatus: "completed" };
    const plain: Session = { ...startupSession, projectless: true };
    let works = [{
      id: "w", sessionId: own.id, title: "写周报", location: "/w", status: "succeeded", runId: "r", approvalMode: "auto_review",
      updatedAt: 1, revision: 1, completed: false, needsCheck: false, worktree: false, files: [],
    }];
    setupMockRuntime({
      listSessions: vi.fn().mockResolvedValue({ items: [plain, own] }),
      readSession: vi.fn().mockImplementation(async (id: string) => ({
        session: id === own.id ? own : plain, runs: [], items: [], stepResolutions: [], throughEventId: 0,
      })),
      listEvents: vi.fn().mockResolvedValue({ items: [], throughEventId: 0, hasMore: false }),
      personal: vi.fn(async (method: string) => {
        if (method === "personal/reset") works = [];
        return method === "personal/listActivities" ? { items: [] } : { id: "reset", works, entries: [], approvals: [] };
      }) as unknown as EidosRuntimeAPI["personal"],
      automation: vi.fn().mockResolvedValue({ items: [] }),
      readPersonalization: vi.fn().mockResolvedValue({ revision: 0, preferences: {} }),
      savePersonalization: vi.fn(),
      readInputDraft: vi.fn().mockResolvedValue({ text: "", references: [] }),
      writeInputDraft: vi.fn().mockResolvedValue({}),
    });
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: /会话|侧边栏|Sessions/ }).catch(() => document.body);
    fireEvent.click(await within(sidebar as HTMLElement).findByText("Startup session"));
    fireEvent.click(await screen.findByRole("button", { name: /^个人助理/ }));
    await screen.findByRole("button", { name: "活动" });
    expect(screen.queryByText("写周报")).toBeNull(); // It belongs to the assistant, not to the sidebar.

    fireEvent.keyDown(window, { key: "f", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "活动" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空记录并重置" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空并重置" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 60)); // The page reads the emptied chat again.
    expect(screen.queryByText("写周报")).toBeNull();

    fireEvent.click(screen.getByText("Startup session"));
    await waitFor(() => expect(document.querySelector(".workspace-main-column")).not.toBeNull());
    expect(document.querySelector(".find-bar")).toBeNull();
  });
});
