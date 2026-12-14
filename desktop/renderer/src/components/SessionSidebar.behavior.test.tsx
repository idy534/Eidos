import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { EidosRuntimeAPI, Session, SessionGitStatus } from "../contracts.js";
import { SessionSidebar } from "./SessionSidebar.js";
import { EIDOS_SESSION_DRAG_MIME, clearActiveSessionDrag, getActiveSessionDrag } from "../session-drag.js";

beforeEach(() => {
  window.eidosRuntime = { memory: vi.fn(async () => ({ scopes: [], documents: [] })) } as unknown as EidosRuntimeAPI;
});

const managedSession: Session = {
  id: "session-managed",
  workspaceRoot: "/repository",
  project: {
    id: "project-a",
    workspaceRoot: "/repository",
    gitAvailable: true,
  },
  worktree: {
    worktreeId: "worktree-a",
    projectId: "project-a",
    repositoryRoot: "/repository",
    worktreeRoot: "/runtime-data/worktrees/a",
    baseRef: "main",
    baseCommit: "a".repeat(40),
    branch: "eidos/a",
    state: "active",
  },
  title: "Managed Thread",
  taskStatus: "completed",
  createdAt: 2,
  updatedAt: 2,
};

const dirtyStatus: SessionGitStatus = {
  worktreeId: "worktree-a",
  branch: "eidos/a",
  head: "b".repeat(40),
  baseRef: "main",
  baseCommit: "a".repeat(40),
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
};

describe("SessionSidebar Project and managed Thread behavior", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("keeps the session menu free of memory controls and memory requests", async () => {
    render(<SessionSidebar
      sessions={[managedSession]} projects={[]} disabled={false} readCompletedSessions={new Set()}
      runtimePresentation={{ tone: "success", label: "Ready" }} onCreate={vi.fn()}
      onCreateInProject={vi.fn()} onSelect={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()}
      onDeleteProject={vi.fn()} onOpenSettings={vi.fn()} />);
    fireEvent.contextMenu(screen.getByRole("button", { name: /Managed Thread/ }));
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
    expect(screen.queryByRole("menuitem", { name: /临时|恢复此任务的记忆|正在读取记忆状态/ })).not.toBeInTheDocument();
    await act(async () => {});
    expect(window.eidosRuntime.memory).not.toHaveBeenCalled();
  });

  it("shows a newly forked Session immediately with the original title and a fork marker", () => {
    const fork: Session = { ...managedSession, id: "forked-session", taskStatus: "new",
      forkedFrom: { sessionId: managedSession.id, runId: "source-run", itemId: "answer", itemCount: 2, createdAt: 3 } };
    render(<SessionSidebar sessions={[fork]} projects={[]} selectedId={fork.id} disabled={false}
      readCompletedSessions={new Set()} runtimePresentation={{ tone: "success", label: "Ready" }}
      onCreate={vi.fn()} onCreateInProject={vi.fn()} onSelect={vi.fn()} onRename={vi.fn()}
      onDelete={vi.fn()} onDeleteProject={vi.fn()} onOpenSettings={vi.fn()} />);
    const button = screen.getByRole("button", { name: /Managed Thread.*分叉会话/ });
    expect(button.querySelector(".session-title")).toHaveTextContent("Managed Thread");
    expect(within(button).getByRole("img", { name: "分叉会话" })).toHaveClass("session-fork-indicator");
  });

  it("keeps legacy untitled forks visible while omitting ordinary unstarted drafts", () => {
    const fork: Session = { ...managedSession, id: "old-fork", taskStatus: "new",
      forkedFrom: { sessionId: managedSession.id, runId: "source-run", itemId: "answer", itemCount: 2, createdAt: 3 } };
    delete fork.title;
    const draft: Session = { ...fork, id: "draft-placeholder" };
    delete draft.forkedFrom;
    const { container } = render(<SessionSidebar sessions={[fork, draft]} projects={[]} selectedId={fork.id} disabled={false}
      readCompletedSessions={new Set()} runtimePresentation={{ tone: "success", label: "Ready" }}
      onCreate={vi.fn()} onCreateInProject={vi.fn()} onSelect={vi.fn()} onRename={vi.fn()}
      onDelete={vi.fn()} onDeleteProject={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(container.querySelector('[data-session-id="old-fork"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="draft-placeholder"]')).toBeNull();
  });

  it("creates another Thread from the Project repository root", async () => {
    const user = userEvent.setup();
    const onCreateInProject = vi.fn();
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        gitStatusBySessionId={new Map([[managedSession.id, dirtyStatus]])}
        onCreate={vi.fn()}
        onCreateInProject={onCreateInProject}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "在 repository 中新建会话" }));

    expect(onCreateInProject).toHaveBeenCalledWith("/repository");
    expect(onCreateInProject).not.toHaveBeenCalledWith("/runtime-data/worktrees/a");
  });

  it("shows the managed branch and a readable dirty indicator", () => {
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        gitStatusBySessionId={new Map([[managedSession.id, dirtyStatus]])}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText("eidos/a")).toBeInTheDocument();
    expect(screen.getByLabelText("有未提交改动")).toBeInTheDocument();
  });

  it("groups a Direct Workspace without showing Git controls", () => {
    const directSession: Session = {
      ...managedSession,
      id: "session-direct",
      project: {
        id: "project-direct",
        workspaceRoot: "/report",
        gitAvailable: false,
      },
      workspaceRoot: "/report",
      worktree: undefined,
    };
    render(
      <SessionSidebar
        sessions={[directSession]}
        projects={[]}
        selectedId={directSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        gitStatusBySessionId={new Map([[directSession.id, dirtyStatus]])}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.queryByText("eidos/a")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("有未提交改动")).not.toBeInTheDocument();
  });

  it("shows an empty Project and allows deleting its metadata", async () => {
    const user = userEvent.setup();
    const project = {
      id: "project-empty",
      workspaceRoot: "/empty-project",
      gitAvailable: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const onDeleteProject = vi.fn();
    render(
      <SessionSidebar
        sessions={[]}
        projects={[project]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={onDeleteProject}
        onOpenSettings={vi.fn()}
      />,
    );

    const region = screen.getByRole("region", { name: "empty-project" });
    const projectToggle = within(region).getByRole("button", { name: "empty-project" });
    fireEvent.contextMenu(projectToggle);

    const deleteItem = await screen.findByRole("menuitem", { name: "删除项目" });
    expect(deleteItem).toBeEnabled();
    await user.click(deleteItem);
    expect(onDeleteProject).toHaveBeenCalledWith(project);
  });

  it("shows Reveal in Finder option in project context menu and triggers onShowInFinder", async () => {
    const user = userEvent.setup();
    const project = {
      id: "project-finder",
      workspaceRoot: "/finder-project",
      gitAvailable: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const onShowInFinder = vi.fn();
    render(
      <SessionSidebar
        sessions={[]}
        projects={[project]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onShowInFinder={onShowInFinder}
        onOpenSettings={vi.fn()}
      />,
    );

    const region = screen.getByRole("region", { name: "finder-project" });
    const projectToggle = within(region).getByRole("button", { name: "finder-project" });
    fireEvent.contextMenu(projectToggle);

    const finderItem = await screen.findByRole("menuitem", { name: "在 Finder 中显示" });
    expect(finderItem).toBeEnabled();
    await user.click(finderItem);
    expect(onShowInFinder).toHaveBeenCalledWith(project);
  });

  it("shows '暂无会话' placeholder when an empty project is expanded, and hides it when collapsed", async () => {
    const user = userEvent.setup();
    const project = {
      id: "project-empty-sessions",
      workspaceRoot: "/empty-sessions-project",
      gitAvailable: false,
      createdAt: 1,
      updatedAt: 1,
    };
    render(
      <SessionSidebar
        sessions={[]}
        projects={[project]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const region = screen.getByRole("region", { name: "empty-sessions-project" });
    const projectToggle = within(region).getByRole("button", { name: "empty-sessions-project" });

    // Initially expanded
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
    const emptyNotice = screen.getByText("暂无会话");
    expect(emptyNotice).toBeVisible();

    // Collapse
    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");
    expect(emptyNotice).not.toBeVisible();

    // Re-expand
    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
    expect(emptyNotice).toBeVisible();
  });

  it("does not show an empty Session as a task in the sidebar", () => {
    render(
      <SessionSidebar
        sessions={[{ ...managedSession, id: "empty-session", taskStatus: "new", title: undefined }]}
        projects={[]}
        selectedId="empty-session"
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.queryByText("新任务")).not.toBeInTheDocument();
    expect(screen.getByText("还没有任务，点击上方按键创建")).toBeInTheDocument();
  });

  it("shows a recent conversation group without a project add button", () => {
    const projectlessSession: Session = {
      ...managedSession,
      id: "projectless-session",
      projectless: true,
      project: undefined,
      worktree: undefined,
      workspaceRoot: "/private/chat-workspaces/session",
      title: "闲聊",
    };
    render(
      <SessionSidebar
        sessions={[projectlessSession]}
        projects={[]}
        selectedId={projectlessSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText("项目")).toBeInTheDocument();
    expect(screen.queryByText("项目与任务")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "最近" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在 最近 中新建会话" })).not.toBeInTheDocument();
  });

  it("removes the leading project chevron and uses a trailing chevron for recent", async () => {
    const user = userEvent.setup();
    const projectlessSession: Session = {
      ...managedSession,
      id: "projectless-session-with-project",
      projectless: true,
      project: undefined,
      worktree: undefined,
      workspaceRoot: "/private/chat-workspaces/session",
      title: "闲聊",
    };
    render(
      <SessionSidebar
        sessions={[managedSession, projectlessSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const projectRegion = screen.getByRole("region", { name: "repository" });
    expect(projectRegion.querySelector(".sidebar-chevron")).not.toBeInTheDocument();
    expect(projectRegion.querySelector(".folder-icon")).toBeInTheDocument();

    const projectToggle = within(projectRegion).getByRole("button", { name: "repository" });
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
    expect(projectToggle.querySelector(".folder-icon--open")).toBeInTheDocument();

    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");
    expect(projectToggle.querySelector(".folder-icon--open")).not.toBeInTheDocument();
    expect(screen.getByText("Managed Thread")).not.toBeVisible();

    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Managed Thread")).toBeVisible();

    const recentRegion = screen.getByRole("region", { name: "最近" });
    const recentToggle = within(recentRegion).getByRole("button", { name: "最近" });
    expect(recentToggle.querySelector(".folder-icon")).not.toBeInTheDocument();
    expect(recentToggle.querySelector(".sidebar-chevron")).toBeInTheDocument();
    expect(recentToggle).toHaveAttribute("aria-expanded", "true");
    expect(recentToggle.querySelector(".sidebar-chevron")).toHaveClass("sidebar-chevron--open");

    await user.click(recentToggle);
    expect(recentToggle).toHaveAttribute("aria-expanded", "false");
    expect(recentToggle.querySelector(".sidebar-chevron")).not.toHaveClass("sidebar-chevron--open");
    expect(screen.getByText("闲聊")).not.toBeVisible();

    await user.click(recentToggle);
    expect(recentToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("闲聊")).toBeVisible();
  });

  it("defaults to showing 6 sessions and shows '展开全部' button when project session count > 6, then collapses and resets", async () => {
    const user = userEvent.setup();
    const sessions: Session[] = Array.from({ length: 8 }, (_, index) => ({
      ...managedSession,
      id: `session-${index + 1}`,
      title: `任务 ${index + 1}`,
      createdAt: 1000 + index,
    }));

    render(
      <SessionSidebar
        sessions={sessions}
        projects={[]}
        selectedId={sessions[0].id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    // sessions are sorted descending by createdAt: 任务 8, 任务 7, 任务 6, 任务 5, 任务 4, 任务 3
    expect(screen.getByText("任务 8")).toBeInTheDocument();
    expect(screen.getByText("任务 7")).toBeInTheDocument();
    expect(screen.getByText("任务 6")).toBeInTheDocument();
    expect(screen.getByText("任务 5")).toBeInTheDocument();
    expect(screen.getByText("任务 4")).toBeInTheDocument();
    expect(screen.getByText("任务 3")).toBeInTheDocument();
    expect(screen.queryByText("任务 2")).not.toBeInTheDocument();
    expect(screen.queryByText("任务 1")).not.toBeInTheDocument();

    const expandAllButton = screen.getByRole("button", { name: "展开全部" });
    expect(expandAllButton).toBeInTheDocument();

    // Click "展开全部"
    await user.click(expandAllButton);

    // All sessions should be displayed, button disappears
    expect(screen.getByText("任务 2")).toBeInTheDocument();
    expect(screen.getByText("任务 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "展开全部" })).not.toBeInTheDocument();

    // Collapse the project
    const projectToggle = screen.getByRole("button", { name: "repository" });
    await user.click(projectToggle);

    // Re-open the project
    await user.click(projectToggle);

    // Should reset to showing top 6 and "展开全部" button reappears
    expect(screen.getByText("任务 8")).toBeInTheDocument();
    expect(screen.getByText("任务 3")).toBeInTheDocument();
    expect(screen.queryByText("任务 2")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开全部" })).toBeInTheDocument();
  });

  it("moves a historical session to the top of its project and recent groups when its updatedAt advances", () => {
    const projectSessions: Session[] = Array.from({ length: 7 }, (_, index) => ({
      ...managedSession,
      id: `session-${index + 1}`,
      title: `项目任务 ${index + 1}`,
      createdAt: 1000 + index,
      updatedAt: index === 0 ? 5000 : 1000 + index,
    }));
    const recentSessions: Session[] = [
      {
        ...managedSession,
        id: "recent-old-active",
        project: undefined,
        worktree: undefined,
        executionMode: "local",
        projectless: true,
        workspaceRoot: "/chat/1",
        title: "历史闲聊重启",
        createdAt: 100,
        updatedAt: 9000,
      },
      {
        ...managedSession,
        id: "recent-newer",
        project: undefined,
        worktree: undefined,
        executionMode: "local",
        projectless: true,
        workspaceRoot: "/chat/2",
        title: "较新闲聊",
        createdAt: 500,
        updatedAt: 500,
      },
    ];

    const { container } = render(
      <SessionSidebar
        sessions={[...projectSessions, ...recentSessions]}
        projects={[]}
        selectedId={projectSessions[0].id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    // session-1 was oldest by createdAt but has the latest updatedAt, so it rises to the top
    // and stays inside the default 6 visible sessions instead of being hidden behind "展开全部".
    const projectGroup = container.querySelector('section[aria-label="repository"]');
    const projectItems = [...(projectGroup?.querySelectorAll(".session-title") ?? [])].map((el) => el.textContent);
    expect(projectItems).toEqual(["项目任务 1", "项目任务 7", "项目任务 6", "项目任务 5", "项目任务 4", "项目任务 3"]);

    const recentGroup = container.querySelector('section[aria-label="最近"]');
    const recentItems = [...(recentGroup?.querySelectorAll(".session-title") ?? [])].map((el) => el.textContent);
    expect(recentItems).toEqual(["历史闲聊重启", "较新闲聊"]);
  });

  it("does not show '展开全部' button when project has 6 or fewer sessions", () => {
    const sessions: Session[] = Array.from({ length: 6 }, (_, index) => ({
      ...managedSession,
      id: `session-${index + 1}`,
      title: `任务 ${index + 1}`,
      createdAt: 1000 + index,
    }));

    render(
      <SessionSidebar
        sessions={sessions}
        projects={[]}
        selectedId={sessions[0].id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    for (let i = 1; i <= 6; i++) {
      expect(screen.getByText(`任务 ${i}`)).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "展开全部" })).not.toBeInTheDocument();
  });

  it("supports '展开全部' and collapse-reset on projectless ('最近') sessions", async () => {
    const user = userEvent.setup();
    const sessions: Session[] = Array.from({ length: 8 }, (_, index) => ({
      ...managedSession,
      id: `recent-session-${index + 1}`,
      projectless: true,
      project: undefined,
      worktree: undefined,
      workspaceRoot: "/private/chat-workspaces/session",
      title: `最近任务 ${index + 1}`,
      createdAt: 1000 + index,
    }));

    render(
      <SessionSidebar
        sessions={sessions}
        projects={[]}
        selectedId={sessions[0].id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText("最近任务 8")).toBeInTheDocument();
    expect(screen.getByText("最近任务 3")).toBeInTheDocument();
    expect(screen.queryByText("最近任务 2")).not.toBeInTheDocument();
    expect(screen.queryByText("最近任务 1")).not.toBeInTheDocument();

    const expandAllButton = screen.getByRole("button", { name: "展开全部" });
    await user.click(expandAllButton);

    expect(screen.getByText("最近任务 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "展开全部" })).not.toBeInTheDocument();

    const recentToggle = screen.getByRole("button", { name: "最近" });
    await user.click(recentToggle);
    await user.click(recentToggle);

    expect(screen.getByText("最近任务 8")).toBeInTheDocument();
    expect(screen.queryByText("最近任务 2")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开全部" })).toBeInTheDocument();
  });

  it("remembers collapsed and expanded project state in localStorage across remounts", async () => {
    const user = userEvent.setup();
    const props = {
      sessions: [managedSession],
      projects: [],
      selectedId: undefined,
      disabled: false,
      readCompletedSessions: new Set<string>(),
      runtimePresentation: { tone: "success", label: "Ready" } as const,
      onCreate: vi.fn(),
      onCreateInProject: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const { unmount } = render(<SessionSidebar {...props} />);

    const projectToggle = screen.getByRole("button", { name: "repository" });
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");

    // Click to collapse
    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");

    // Unmount and remount SessionSidebar
    unmount();
    const { unmount: unmount2 } = render(<SessionSidebar {...props} />);

    const projectToggleAfterRemount = screen.getByRole("button", { name: "repository" });
    expect(projectToggleAfterRemount).toHaveAttribute("aria-expanded", "false");

    // Click to expand again
    await user.click(projectToggleAfterRemount);
    expect(projectToggleAfterRemount).toHaveAttribute("aria-expanded", "true");

    // Remount again to verify it stays expanded
    unmount2();
    render(<SessionSidebar {...props} />);
    const projectToggleFinal = screen.getByRole("button", { name: "repository" });
    expect(projectToggleFinal).toHaveAttribute("aria-expanded", "true");
  });

  it("remembers collapsed '最近' group state in localStorage across remounts", async () => {
    const user = userEvent.setup();
    const recentSession: Session = {
      id: "recent-1",
      workspaceRoot: "/recent",
      projectless: true,
      title: "闲聊任务",
      createdAt: 10,
    };
    const props = {
      sessions: [recentSession],
      projects: [],
      selectedId: undefined,
      disabled: false,
      readCompletedSessions: new Set<string>(),
      runtimePresentation: { tone: "success", label: "Ready" } as const,
      onCreate: vi.fn(),
      onCreateInProject: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const { unmount } = render(<SessionSidebar {...props} />);

    const recentToggle = screen.getByRole("button", { name: "最近" });
    expect(recentToggle).toHaveAttribute("aria-expanded", "true");

    // Collapse "最近"
    await user.click(recentToggle);
    expect(recentToggle).toHaveAttribute("aria-expanded", "false");

    // Unmount and remount
    unmount();
    render(<SessionSidebar {...props} />);
    const recentToggleAfterRemount = screen.getByRole("button", { name: "最近" });
    expect(recentToggleAfterRemount).toHaveAttribute("aria-expanded", "false");
  });

  it("auto-reveals a collapsed project when switching to a session inside it, but allows manual collapse while active", async () => {
    const user = userEvent.setup();
    const otherSession: Session = {
      id: "session-other",
      workspaceRoot: "/other",
      projectless: true,
      title: "Other Thread",
      createdAt: 1,
    };
    const props = {
      sessions: [managedSession, otherSession],
      projects: [],
      selectedId: "session-other",
      disabled: false,
      readCompletedSessions: new Set<string>(),
      runtimePresentation: { tone: "success", label: "Ready" } as const,
      onCreate: vi.fn(),
      onCreateInProject: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const { rerender } = render(<SessionSidebar {...props} />);

    const projectToggle = screen.getByRole("button", { name: "repository" });
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");

    // Collapse the repository project
    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");

    // Switch selectedId to the managedSession inside repository project
    rerender(<SessionSidebar {...props} selectedId={managedSession.id} />);

    // It should auto-reveal (expand) the repository project!
    expect(projectToggle).toHaveAttribute("aria-expanded", "true");

    // Now while active on managedSession, user manually collapses repository project
    await user.click(projectToggle);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");

    // Re-rendering with the same selectedId should NOT force re-expansion
    rerender(<SessionSidebar {...props} selectedId={managedSession.id} />);
    expect(projectToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("scrolls active session into view when selectedId changes", async () => {
    const scrollIntoViewSpy = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    const props = {
      sessions: [managedSession],
      projects: [],
      selectedId: undefined,
      disabled: false,
      readCompletedSessions: new Set<string>(),
      runtimePresentation: { tone: "success", label: "Ready" } as const,
      onCreate: vi.fn(),
      onCreateInProject: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const { rerender } = render(<SessionSidebar {...props} />);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    rerender(<SessionSidebar {...props} selectedId={managedSession.id} />);

    await vi.waitFor(() => {
      expect(scrollIntoViewSpy).toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "smooth", block: "center" }),
      );
    });
  });

  it("does not scroll back to the active session when browsing project groups", async () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const otherSession: Session = {
      id: "session-other-project",
      workspaceRoot: "/other-project",
      title: "Other Project Thread",
      createdAt: 3,
    };
    const props = {
      sessions: [managedSession, otherSession],
      projects: [],
      selectedId: managedSession.id,
      disabled: false,
      readCompletedSessions: new Set<string>(),
      runtimePresentation: { tone: "success", label: "Ready" } as const,
      onCreate: vi.fn(),
      onCreateInProject: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const { rerender, unmount } = render(<SessionSidebar {...props} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      scrollIntoView.mockClear();
      const nav = screen.getByRole("navigation");
      nav.scrollTop = 120;

      // Browsing both another project and the current project is not navigation.
      for (const name of ["other-project", "repository"]) {
        const toggle = screen.getByRole("button", { name });
        for (const expanded of [false, true]) {
          fireEvent.click(toggle);
          await act(async () => { await vi.advanceTimersByTimeAsync(500); });
          expect(toggle).toHaveAttribute("aria-expanded", String(expanded));
          expect(scrollIntoView).not.toHaveBeenCalled();
          expect(nav.scrollTop).toBe(120);
          expect(nav.querySelector("button.selected")).toHaveAttribute("aria-current", "page");
        }
      }

      rerender(<SessionSidebar {...props} sessions={[...props.sessions]} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      unmount();
      scrollIntoView.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shows project hover tooltip with project name and folder path on hover", async () => {
    vi.useFakeTimers();
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const projectToggle = screen.getByRole("button", { name: "repository" });
    fireEvent.mouseEnter(projectToggle);

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(within(tooltip).getByText("repository")).toBeInTheDocument();
    expect(within(tooltip).getByText("1 次对话")).toBeInTheDocument();
    expect(within(tooltip).getByText("/repository")).toBeInTheDocument();

    act(() => {
      fireEvent.mouseLeave(projectToggle);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it("shows project hover tooltip with multi-root folders, badge, and primary indicator on hover", async () => {
    vi.useFakeTimers();
    const multiRootProject = {
      id: "multi-root-proj",
      name: "Office-Test",
      workspaceRoot: "/work/office-main",
      primaryRootId: "root-main",
      roots: [
        { id: "root-sub", path: "/work/office-sub", shared: true },
        { id: "root-main", path: "/work/office-main" },
      ],
      gitAvailable: true,
      createdAt: 100,
      updatedAt: 100,
    };
    render(
      <SessionSidebar
        sessions={[]}
        projects={[multiRootProject]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const projectToggle = screen.getByRole("button", { name: "Office-Test" });
    fireEvent.mouseEnter(projectToggle);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(within(tooltip).getByText("Office-Test")).toBeInTheDocument();
    expect(within(tooltip).getByText("0 次对话")).toBeInTheDocument();
    expect(within(tooltip).getByText("/work/office-main")).toBeInTheDocument();
    expect(within(tooltip).getByText("/work/office-sub")).toBeInTheDocument();

    const rootRows = within(tooltip).getAllByRole("listitem");
    expect(rootRows).toHaveLength(2);
    expect(rootRows[0]?.querySelector(".sidebar-hover-card__root-icon--primary")).toBeTruthy();
    expect(rootRows[1]?.querySelector(".sidebar-hover-card__root-icon--muted")).toBeTruthy();

    vi.useRealTimers();
  });

  it("shows project hover tooltip when hovering on the project add button inside the row", async () => {
    vi.useFakeTimers();
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const addButton = screen.getByRole("button", { name: "在 repository 中新建会话" });
    fireEvent.mouseEnter(addButton);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(within(tooltip).getByText("repository")).toBeInTheDocument();

    act(() => {
      fireEvent.mouseLeave(addButton);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it("shows session hover tooltip with full title, parent project, and session time on hover", async () => {
    vi.useFakeTimers();
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const sessionButton = screen.getByRole("button", { name: /Managed Thread/ });
    fireEvent.mouseEnter(sessionButton);

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(within(tooltip).getByText("Managed Thread")).toBeInTheDocument();
    expect(within(tooltip).getByText("所属项目")).toBeInTheDocument();
    expect(within(tooltip).getByText("repository")).toBeInTheDocument();
    expect(within(tooltip).getByText("最近会话")).toBeInTheDocument();

    act(() => {
      fireEvent.mouseLeave(sessionButton);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it("does not show 所属项目 on hover for projectless (最近) session", async () => {
    vi.useFakeTimers();
    const projectlessSession: Session = {
      ...managedSession,
      id: "projectless-session",
      projectless: true,
      project: undefined,
      worktree: undefined,
      workspaceRoot: "/private/chat-workspaces/session",
      title: "闲聊任务",
    };

    render(
      <SessionSidebar
        sessions={[projectlessSession]}
        projects={[]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const sessionButton = screen.getByRole("button", { name: /闲聊任务/ });
    fireEvent.mouseEnter(sessionButton);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(within(tooltip).getByText("闲聊任务")).toBeInTheDocument();
    expect(within(tooltip).getByText("最近会话")).toBeInTheDocument();
    expect(within(tooltip).queryByText("所属项目")).not.toBeInTheDocument();

    act(() => {
      fireEvent.mouseLeave(sessionButton);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it("keeps tooltip open when cursor moves from trigger to tooltip card for text selection", async () => {
    vi.useFakeTimers();
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={undefined}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const sessionButton = screen.getByRole("button", { name: /Managed Thread/ });
    fireEvent.mouseEnter(sessionButton);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();

    // Mouse leaves trigger and enters tooltip card within grace period
    act(() => {
      fireEvent.mouseLeave(sessionButton);
      fireEvent.mouseEnter(tooltip);
    });

    // Advance past grace period
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    // Tooltip stays open so user can select text
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    expect(within(tooltip).getByText("Managed Thread")).toBeInTheDocument();

    // Mouse leaves tooltip
    act(() => {
      fireEvent.mouseLeave(tooltip);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    vi.useRealTimers();
  });
});

describe("SessionSidebar fork origin hover", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const parent: Session = {
    ...managedSession, id: "parent-fork", title: "直接来源",
    forkedFrom: { sessionId: managedSession.id, runId: "root-run", itemId: "root-answer", itemCount: 2, createdAt: 3 },
  };
  const fork: Session = {
    id: "projectless-fork", title: parent.title, workspaceRoot: "/chat-workspaces/fork", projectless: true,
    taskStatus: "new", createdAt: 4, updatedAt: 4,
    forkedFrom: { sessionId: parent.id, runId: "parent-run", itemId: "parent-answer", itemCount: 4, createdAt: 4 },
  };
  const props = {
    projects: [], selectedId: fork.id, disabled: false, readCompletedSessions: new Set<string>(),
    runtimePresentation: { tone: "success" as const, label: "Ready" },
    onCreate: vi.fn(), onCreateInProject: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(),
    onDeleteProject: vi.fn(), onOpenSettings: vi.fn(),
  };

  it.each([false, true])("opens the automation source from a scheduled Session (pinned: %s)", async (pinned) => {
    const generated: Session = { ...parent, id: "scheduled-session", title: "每日一个为什么",
      automationOrigin: { automationId: "task-id", revision: 1, occurrenceId: "occurrence-id", scheduledFor: "manual:hidden-id" } };
    delete generated.forkedFrom;
    const open = vi.fn();
    const onSelect = vi.fn();
    const { container } = render(<SessionSidebar {...props} selectedId={generated.id} sessions={[generated]} onSelect={onSelect}
      onOpenAutomation={open} pins={pinned ? [{ kind: "session", id: generated.id }] : []} />);
    const trigger = container.querySelector<HTMLElement>('[data-session-id="scheduled-session"] button')!;
    expect(trigger.querySelector(".session-title")).toHaveTextContent("每日一个为什么");
    expect(within(trigger).getByRole("img", { name: "定时任务会话" })).toHaveClass("session-automation-indicator");
    fireEvent.mouseEnter(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("会话来源");
    expect(tooltip).not.toHaveTextContent("manual:");
    act(() => { fireEvent.mouseLeave(trigger); fireEvent.mouseEnter(tooltip); });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    fireEvent.click(within(tooltip).getByRole("button", { name: "打开来源定时任务" }));
    expect(open).toHaveBeenCalledExactlyOnceWith("task-id");
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it.each([false, true])("opens the immediate source with its updated name (pinned: %s)", async (pinned) => {
    const onSelect = vi.fn();
    const pins = pinned ? [{ kind: "session" as const, id: fork.id }] : [];
    const { container, rerender } = render(<SessionSidebar {...props} pins={pins}
      sessions={[managedSession, parent, fork]} onSelect={onSelect} />);
    const trigger = container.querySelector<HTMLElement>(`[data-session-id="${fork.id}"] button`)!;
    fireEvent.mouseEnter(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(300));

    const renamed = { ...parent, title: "直接来源的新名称" };
    rerender(<SessionSidebar {...props} pins={pins} sessions={[managedSession, renamed, fork]} onSelect={onSelect} />);
    const tooltip = screen.getByRole("tooltip");
    const source = within(tooltip).getByRole("button", { name: "打开来源会话：直接来源的新名称" });
    expect(within(tooltip).queryByRole("button", { name: /Managed Thread/ })).not.toBeInTheDocument();
    act(() => {
      fireEvent.mouseLeave(trigger);
      fireEvent.mouseEnter(tooltip);
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    fireEvent.click(source);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(renamed);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("keeps the source button available while it has keyboard focus", async () => {
    const { container } = render(<SessionSidebar {...props} sessions={[parent, fork]} onSelect={vi.fn()} />);
    const trigger = container.querySelector<HTMLElement>(`[data-session-id="${fork.id}"] button`)!;
    fireEvent.focus(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const tooltip = screen.getByRole("tooltip");
    const source = within(tooltip).getByRole("button", { name: "打开来源会话：直接来源" });
    act(() => {
      source.focus();
      fireEvent.mouseLeave(trigger);
      fireEvent.mouseLeave(tooltip);
    });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    act(() => source.blur());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("removes the source button when the source disappears and respects disabled navigation", async () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(<SessionSidebar {...props} sessions={[parent, fork]} onSelect={onSelect} />);
    fireEvent.mouseEnter(container.querySelector<HTMLElement>(`[data-session-id="${fork.id}"] button`)!);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    rerender(<SessionSidebar {...props} sessions={[parent, fork]} onSelect={onSelect} disabled />);
    const source = screen.getByRole("button", { name: "打开来源会话：直接来源" });
    expect(source).toBeDisabled();
    fireEvent.click(source);
    expect(onSelect).not.toHaveBeenCalled();

    rerender(<SessionSidebar {...props} sessions={[fork]} onSelect={onSelect} />);
    expect(screen.getByText("来源会话不可用")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /打开来源会话/ })).not.toBeInTheDocument();
  });
});

describe("SessionSidebar brand header", () => {
  it("renders the integrated [E]idos wordmark with tight-cropped glyph and minimal Desktop pill", () => {
    const { container } = render(
      <SessionSidebar
        sessions={[]}
        projects={[]}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const wordmark = container.querySelector(".brand-wordmark");
    expect(wordmark).not.toBeNull();
    const glyphSvg = wordmark?.querySelector(".brand-mark svg");
    expect(glyphSvg).toHaveAttribute("viewBox", "80 80 352 352");
    expect(glyphSvg).toHaveAttribute("aria-hidden", "true");

    const name = wordmark?.querySelector(".brand-name");
    expect(name).toHaveTextContent("Eidos");
    expect(name?.querySelector(".sr-only")).toHaveTextContent("E");

    const badge = container.querySelector(".brand-titles .brand-badge");
    expect(badge).toHaveTextContent("Desktop");
  });
});

describe("SessionSidebar scrollbar visibility", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the scrollbar only while scrolling and hides it after scrolling stops", async () => {
    vi.useFakeTimers();
    render(
      <SessionSidebar
        sessions={[]}
        projects={[]}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "项目与最近" });
    expect(nav).not.toHaveClass("is-scrolling");

    fireEvent.scroll(nav);
    expect(nav).toHaveClass("is-scrolling");

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(nav).toHaveClass("is-scrolling");

    // Another scroll resets the idle timer
    fireEvent.scroll(nav);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(nav).toHaveClass("is-scrolling");

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(nav).not.toHaveClass("is-scrolling");
  });
});

describe("SessionSidebar drag-to-reference and context menu action", () => {
  afterEach(() => {
    clearActiveSessionDrag();
    vi.useRealTimers();
  });

  it("allows dragging non-selected persisted sessions without text/plain, blocks self and draft drags, and preserves click selection", async () => {
    vi.useFakeTimers();
    const otherSession: Session = {
      ...managedSession,
      id: "session-other",
      title: "查看抖音CLI工具",
      createdAt: 3,
      updatedAt: 3,
    };
    const draftSession: Session = {
      ...managedSession,
      id: "draft-1",
      title: "临时草稿",
      createdAt: 4,
      updatedAt: 4,
    };
    const onSelect = vi.fn();

    render(
      <SessionSidebar
        sessions={[managedSession, otherSession, draftSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={onSelect}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const selectedBtn = screen.getByRole("button", { name: /Managed Thread/ });
    const otherBtn = screen.getByRole("button", { name: /查看抖音CLI工具/ });
    const draftBtn = screen.getByRole("button", { name: /临时草稿/ });

    expect(selectedBtn).toHaveAttribute("draggable", "false");
    expect(otherBtn).toHaveAttribute("draggable", "true");
    expect(draftBtn).toHaveAttribute("draggable", "false");

    // Hover to show tooltip, then verify dragstart dismisses tooltip and sets custom MIME only.
    fireEvent.mouseEnter(otherBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    const stored = new Map<string, string>();
    const setDragImage = vi.fn();
    const dataTransfer = {
      effectAllowed: "none",
      setData: vi.fn((type: string, value: string) => {
        stored.set(type, value);
      }),
      setDragImage,
    };

    fireEvent.dragStart(otherBtn, { dataTransfer });

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(dataTransfer.effectAllowed).toBe("copy");
    expect(stored.get(EIDOS_SESSION_DRAG_MIME)).toBe(JSON.stringify({
      sessionId: "session-other",
      title: "查看抖音CLI工具",
    }));
    expect(stored.has("text/plain")).toBe(false);
    expect(setDragImage).toHaveBeenCalledTimes(1);
    expect(otherBtn).toHaveClass("is-dragging");
    expect(getActiveSessionDrag()).toEqual({ sessionId: "session-other", title: "查看抖音CLI工具" });

    fireEvent.dragEnd(otherBtn);
    expect(otherBtn).not.toHaveClass("is-dragging");
    expect(getActiveSessionDrag()).toBeNull();

    // Clicking a draggable session still selects it.
    fireEvent.click(otherBtn);
    expect(onSelect).toHaveBeenCalledWith(otherSession);
  });

  it("disables dragging when sidebar is disabled", () => {
    render(
      <SessionSidebar
        sessions={[managedSession]}
        projects={[]}
        selectedId={undefined}
        disabled={true}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /Managed Thread/ })).toHaveAttribute("draggable", "false");
  });

  it("renders '引用到当前输入框' in session context menu with proper enabled/disabled states", () => {
    const otherSession: Session = {
      ...managedSession,
      id: "session-other",
      title: "查看抖音CLI工具",
      createdAt: 3,
      updatedAt: 3,
    };
    const draftSession: Session = {
      ...managedSession,
      id: "draft-1",
      title: "临时草稿",
      createdAt: 4,
      updatedAt: 4,
    };
    const onReferenceSession = vi.fn();

    const { rerender } = render(
      <SessionSidebar
        sessions={[managedSession, otherSession, draftSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
        canReferenceSession={true}
        onReferenceSession={onReferenceSession}
      />,
    );

    // Selected session -> disabled
    fireEvent.contextMenu(screen.getByRole("button", { name: /Managed Thread/ }), { clientX: 20, clientY: 20 });
    expect(screen.getByRole("menuitem", { name: "引用到当前输入框" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });

    // Draft session -> disabled
    fireEvent.contextMenu(screen.getByRole("button", { name: /临时草稿/ }), { clientX: 20, clientY: 20 });
    expect(screen.getByRole("menuitem", { name: "引用到当前输入框" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });

    // Another persisted session -> enabled and triggers callback
    fireEvent.contextMenu(screen.getByRole("button", { name: /查看抖音CLI工具/ }), { clientX: 20, clientY: 20 });
    const menuItem = screen.getByRole("menuitem", { name: "引用到当前输入框" });
    expect(menuItem).toBeEnabled();
    fireEvent.click(menuItem);
    expect(onReferenceSession).toHaveBeenCalledWith(otherSession);

    // When composer editor is unavailable (e.g., settings open or approval slot), menu item is disabled
    rerender(
      <SessionSidebar
        sessions={[managedSession, otherSession]}
        projects={[]}
        selectedId={managedSession.id}
        disabled={false}
        readCompletedSessions={new Set()}
        runtimePresentation={{ tone: "success", label: "Ready" }}
        onCreate={vi.fn()}
        onCreateInProject={vi.fn()}
        onSelect={vi.fn()}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onDeleteProject={vi.fn()}
        onOpenSettings={vi.fn()}
        canReferenceSession={false}
        onReferenceSession={onReferenceSession}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /查看抖音CLI工具/ }), { clientX: 20, clientY: 20 });
    expect(screen.getByRole("menuitem", { name: "引用到当前输入框" })).toBeDisabled();
  });
});

describe("SessionSidebar hover tooltip status and lazy Git loading", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const localGitSession: Session = {
    id: "local-git-session",
    workspaceRoot: "/workspace/af-x",
    executionMode: "local",
    project: {
      id: "proj-afx",
      name: "AF-X",
      workspaceRoot: "/workspace/af-x",
      gitAvailable: true,
    },
    title: "检查代码库状态",
    taskStatus: "completed",
    createdAt: 100,
    updatedAt: 200,
  };

  const baseProps = {
    projects: [],
    selectedId: undefined,
    disabled: false,
    readCompletedSessions: new Set([localGitSession.id]),
    runtimePresentation: { tone: "success" as const, label: "Ready" },
    onCreate: vi.fn(),
    onCreateInProject: vi.fn(),
    onSelect: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onDeleteProject: vi.fn(),
    onOpenSettings: vi.fn(),
  };

  it("opens the tooltip immediately with read-completed status and non-blocking Git loading, then fills in live Git details", async () => {
    let resolveGit: ((status: SessionGitStatus | undefined) => void) | undefined;
    const onEnsureSessionGitStatus = vi.fn(
      () => new Promise<SessionGitStatus | undefined>((resolve) => { resolveGit = resolve; }),
    );

    const { container, rerender } = render(
      <SessionSidebar
        {...baseProps}
        sessions={[localGitSession]}
        gitStatusBySessionId={new Map()}
        onEnsureSessionGitStatus={onEnsureSessionGitStatus}
      />,
    );

    const trigger = container.querySelector<HTMLElement>(`[data-session-id="${localGitSession.id}"] button`)!;
    fireEvent.mouseEnter(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(220));

    // Tooltip appears immediately without waiting for Git RPC, showing explicit completed status + loading state
    const tooltip = screen.getByRole("tooltip");
    expect(within(tooltip).getByText("任务状态")).toBeInTheDocument();
    expect(within(tooltip).getByText("已完成")).toBeInTheDocument();
    expect(within(tooltip).getByText("Git 状态")).toBeInTheDocument();
    expect(within(tooltip).getByText("读取中…")).toBeInTheDocument();
    expect(onEnsureSessionGitStatus).toHaveBeenCalledExactlyOnceWith(localGitSession.id);

    const loadedStatus: SessionGitStatus = {
      worktreeId: null,
      branch: "main",
      head: "da7ef8ad99",
      baseRef: null,
      baseCommit: null,
      dirty: true,
      stagedCount: 1,
      unstagedCount: 2,
      untrackedCount: 0,
      conflictCount: 0,
      stagedFiles: ["a.ts"],
      unstagedFiles: ["b.ts", "c.ts"],
      untrackedFiles: [],
      conflictFiles: [],
      observedAt: 300,
    };

    await act(async () => {
      resolveGit?.(loadedStatus);
      await Promise.resolve();
    });
    rerender(
      <SessionSidebar
        {...baseProps}
        sessions={[localGitSession]}
        gitStatusBySessionId={new Map([[localGitSession.id, loadedStatus]])}
        onEnsureSessionGitStatus={onEnsureSessionGitStatus}
      />,
    );

    expect(within(tooltip).queryByText("读取中…")).not.toBeInTheDocument();
    expect(within(tooltip).getByText("main")).toBeInTheDocument();
    expect(within(tooltip).getByText("未提交改动")).toBeInTheDocument();
    expect(within(tooltip).getByText("暂存 1")).toBeInTheDocument();
    expect(within(tooltip).getByText("修改 2")).toBeInTheDocument();
    expect(within(tooltip).getByText("da7ef8a")).toBeInTheDocument();
  });

  it("does not trigger Git loading on quick pointer pass-through before tooltip opens", async () => {
    const onEnsureSessionGitStatus = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <SessionSidebar
        {...baseProps}
        sessions={[localGitSession]}
        gitStatusBySessionId={new Map()}
        onEnsureSessionGitStatus={onEnsureSessionGitStatus}
      />,
    );

    const trigger = container.querySelector<HTMLElement>(`[data-session-id="${localGitSession.id}"] button`)!;
    fireEvent.mouseEnter(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(100));
    fireEvent.mouseLeave(trigger);
    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(onEnsureSessionGitStatus).not.toHaveBeenCalled();
  });

  it("falls back gracefully on Git load failure and skips RPC for removed worktrees", async () => {
    const onEnsureSessionGitStatus = vi.fn().mockRejectedValue(new Error("git failed"));
    const deletedWorktreeSession: Session = {
      ...managedSession,
      id: "deleted-wt-session",
      title: "构建 Windows 安装包",
      taskStatus: "failed",
      worktree: {
        ...managedSession.worktree!,
        branch: "chore/win-installer",
        state: "deleted",
      },
    };

    const { container } = render(
      <SessionSidebar
        {...baseProps}
        sessions={[localGitSession, deletedWorktreeSession]}
        gitStatusBySessionId={new Map()}
        onEnsureSessionGitStatus={onEnsureSessionGitStatus}
      />,
    );

    // Local Git error -> graceful fallback text
    const localTrigger = container.querySelector<HTMLElement>(`[data-session-id="${localGitSession.id}"] button`)!;
    fireEvent.mouseEnter(localTrigger);
    await act(async () => vi.advanceTimersByTimeAsync(220));
    await act(async () => { await Promise.resolve(); });
    expect(within(screen.getByRole("tooltip")).getByText("暂不可读取")).toBeInTheDocument();
    expect(onEnsureSessionGitStatus).toHaveBeenCalledTimes(1);

    // Move to deleted worktree -> shows removed badge without triggering RPC
    const deletedTrigger = container.querySelector<HTMLElement>(`[data-session-id="${deletedWorktreeSession.id}"] button`)!;
    fireEvent.mouseEnter(deletedTrigger);
    await act(async () => vi.advanceTimersByTimeAsync(100));
    const tooltip = screen.getByRole("tooltip");
    expect(within(tooltip).getByText("失败")).toBeInTheDocument();
    expect(within(tooltip).getByText("chore/win-installer")).toBeInTheDocument();
    expect(within(tooltip).getByText("工作树已移除")).toBeInTheDocument();
    expect(onEnsureSessionGitStatus).toHaveBeenCalledTimes(1);
  });

  it("triggers Eido poke squish and smile on clicking the sidebar companion entry", async () => {
    vi.useFakeTimers();
    try {
      const onOpenPersonal = vi.fn();
      render(
        <SessionSidebar
          sessions={[]}
          projects={[]}
          selectedId={undefined}
          disabled={false}
          readCompletedSessions={new Set()}
          runtimePresentation={{ tone: "success", label: "Ready" }}
          onCreate={vi.fn()}
          onCreateInProject={vi.fn()}
          onSelect={vi.fn()}
          onRename={vi.fn()}
          onDelete={vi.fn()}
          onDeleteProject={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenPersonal={onOpenPersonal}
        />,
      );

      const personalBtn = screen.getByRole("button", { name: "个人助理" });
      const orb = personalBtn.querySelector(".personal-orb");
      expect(orb).not.toHaveClass("is-poked");
      expect(orb).toHaveAttribute("data-mood", "idle");

      fireEvent.click(personalBtn);
      expect(onOpenPersonal).toHaveBeenCalledTimes(1);
      expect(orb).toHaveClass("is-poked");
      expect(orb).toHaveAttribute("data-mood", "success");

      await act(async () => vi.advanceTimersByTimeAsync(950));
      expect(orb).not.toHaveClass("is-poked");
      expect(orb).toHaveAttribute("data-mood", "idle");
    } finally {
      vi.useRealTimers();
    }
  });
});
