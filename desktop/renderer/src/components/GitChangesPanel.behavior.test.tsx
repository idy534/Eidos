import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EidosRuntimeAPI, Item, ReviewComment, SessionGitDiff, SessionGitStatus } from "../contracts.js";
import { revealFileLabel } from "../platform.js";
import { ArtifactProvider } from "./ArtifactContext.js";
import { GitChangesPanel } from "./GitChangesPanel.js";
import { InputContextProvider } from "./InputContext.js";


const status: SessionGitStatus = {
  worktreeId: "worktree-a",
  branch: "eidos/a",
  head: "b".repeat(40),
  baseRef: "main",
  baseCommit: "a".repeat(40),
  dirty: true,
  stagedCount: 1,
  unstagedCount: 1,
  untrackedCount: 1,
  conflictCount: 1,
  stagedFiles: ["README.md"],
  unstagedFiles: ["src/index.ts"],
  untrackedFiles: ["new file.txt"],
  conflictFiles: ["conflict.txt"],
  observedAt: 1,
};

function fileDiff(path: string): SessionGitDiff {
  return {
    scope: "head",
    compareRef: null,
    baseCommit: "a".repeat(40),
    head: "b".repeat(40),
    dirty: true,
    changedFiles: [path],
    unifiedDiff: [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n"),
    diffHash: "d".repeat(64),
    truncated: false,
    additions: 1,
    deletions: 1,
    statsIncomplete: false,
    fileStats: [{ path, additions: 1, deletions: 1, statsIncomplete: false }],
    observedAt: 1,
  };
}

function summaryDiff(overrides: Partial<SessionGitDiff> = {}): SessionGitDiff {
  const paths = ["README.md", "src/index.ts", "new file.txt", "conflict.txt"];
  return {
    ...fileDiff("README.md"),
    changedFiles: paths,
    unifiedDiff: paths.map((path) => fileDiff(path).unifiedDiff).join("\n"),
    diffHash: "e".repeat(64),
    additions: paths.length,
    deletions: paths.length,
    fileStats: paths.map((path) => ({
      path,
      additions: 1,
      deletions: 1,
      statsIncomplete: false,
    })),
    ...overrides,
  };
}

function renderPanel(
  overrides: Partial<Parameters<typeof GitChangesPanel>[0]> = {},
  provideSummary = true,
) {
  const readDiff = vi.fn((_: string, __: string, path?: string) => (
    Promise.resolve(path ? fileDiff(path) : summaryDiff())
  ));
  const openInEditor = vi.fn().mockResolvedValue(undefined);
  const listComments = vi.fn().mockResolvedValue([]);
  const createComment = vi.fn().mockImplementation((sessionId, input) => Promise.resolve({
    id: input.commentId,
    sessionId,
    ...input,
    status: "active",
    createdAt: 1,
    updatedAt: 1,
  } satisfies ReviewComment));
  const deleteComment = vi.fn().mockResolvedValue("comment-a");
  const onRefresh = vi.fn();
  const result = render(
    <GitChangesPanel
      sessionId="session-a"
      workspaceRoot="/workspace"
      scope="head"
      status={status}
      loading={false}
      error={undefined}
      onScopeChange={vi.fn()}
      onRefresh={onRefresh}
      readDiff={readDiff}
      openInEditor={openInEditor}
      listComments={listComments}
      createComment={createComment}
      deleteComment={deleteComment}
      {...(provideSummary ? { summary: summaryDiff() } : {})}
      {...overrides}
    />,
  );
  return {
    result, readDiff, openInEditor, onRefresh,
    listComments, createComment, deleteComment,
  };
}

describe("GitChangesPanel", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("previews a draft across project repositories without session-only requests", async () => {
    const draftId = "draft-11111111-1111-4111-8111-111111111111";
    const repositoryGit = vi.fn<EidosRuntimeAPI["repositoryGit"]>(async (request) => {
      expect(request.parameters).toMatchObject({ sessionId: draftId, projectId: "project-a" });
      if (request.method === "session/gitStatus") return status;
      if (request.method === "session/gitDiff") return summaryDiff();
      throw new Error(`Unexpected draft request: ${request.method}`);
    });
    const createSession = vi.fn();
    const readSessionGitRemoteStatus = vi.fn();
    vi.stubGlobal("eidosRuntime", { repositoryGit, createSession, readSessionGitRemoteStatus });
    renderPanel({
      sessionId: draftId, projectId: "project-a", workflowDisabled: true,
      roots: [
        { id: "first", path: "/first", repositoryRoot: "/first" },
        { id: "second", path: "/second", repositoryRoot: "/second" },
      ],
    });
    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    expect(screen.queryByText("草稿仅预览变更。创建聊天后可添加评论和执行 Git 操作。")).not.toBeInTheDocument();
    expect(screen.queryByText(/Git 操作覆盖整个仓库/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    expect(await screen.findAllByText("new")).not.toHaveLength(0);
    const gutter = document.querySelector(".diff-gutter");
    expect(gutter).not.toBeNull();
    fireEvent.click(gutter!);
    expect(screen.queryByRole("textbox", { name: "审阅评论" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在编辑器中打开 README.md" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "选择 Git 仓库" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "second" }));
    await waitFor(() => expect(repositoryGit).toHaveBeenCalledWith(expect.objectContaining({
      rootId: "second", method: "session/gitStatus",
    })));
    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    expect(repositoryGit.mock.calls.every(([request]) => ["session/gitStatus", "session/gitDiff"].includes(request.method))).toBe(true);
    expect(createSession).not.toHaveBeenCalled();
    expect(readSessionGitRemoteStatus).not.toHaveBeenCalled();
  });

  it("keeps draft loading and error states recoverable with refresh", async () => {
    const pending = Promise.withResolvers<SessionGitStatus>();
    const readStatus = vi.fn().mockImplementation(() => pending.promise);
    const repositoryGit = vi.fn<EidosRuntimeAPI["repositoryGit"]>((request) => (
      request.method === "session/gitStatus" ? readStatus() : Promise.resolve(summaryDiff())
    ));
    vi.stubGlobal("eidosRuntime", { repositoryGit });
    renderPanel({
      sessionId: "draft-11111111-1111-4111-8111-111111111111", projectId: "project-a",
      roots: [{ id: "first", path: "/first", repositoryRoot: "/first" }],
      workflowDisabled: true,
    });
    expect(await screen.findByText("正在读取…")).toBeInTheDocument();
    pending.reject(new Error("Draft preview unavailable"));
    expect(await screen.findByRole("alert")).toHaveTextContent("操作失败，请查看 Runtime 日志。");
    readStatus.mockResolvedValue(status);
    fireEvent.click(screen.getByRole("button", { name: "刷新 Git 变更" }));
    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders all changed files as collapsed accordions and requests only expanded file Diffs", async () => {
    const { readDiff } = renderPanel();

    expect(screen.getByRole("region", { name: "已暂存" })).toHaveTextContent("README.md");
    expect(screen.getByRole("region", { name: "修改" })).toHaveTextContent("src/index.ts");
    expect(screen.getByRole("region", { name: "未跟踪" })).toHaveTextContent("new file.txt");
    expect(screen.getByRole("region", { name: "冲突" })).toHaveTextContent("conflict.txt");
    expect(screen.getByRole("button", { name: "README.md" })).toHaveAttribute(
      "aria-expanded", "false",
    );
    expect(screen.getByRole("button", { name: "README.md" })).toHaveTextContent("+1");
    expect(screen.getByRole("button", { name: "README.md" })).toHaveTextContent("-1");
    expect(readDiff).not.toHaveBeenCalled();
    expect(screen.getByText("+4")).toBeInTheDocument();
    expect(screen.getByText("-4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "src/index.ts" }));
    await waitFor(() => expect(readDiff).toHaveBeenLastCalledWith(
      "session-a", "head", "src/index.ts",
    ));
    expect(await screen.findByText("old")).toBeInTheDocument();
    expect(await screen.findByText("new")).toBeInTheDocument();
    expect(document.querySelector(".git-diff-unified")).toBeInTheDocument();
    expect(document.querySelector(".git-diff-unified .git-diff-line-numbers")).toBeInTheDocument();
  });

  it("loads one summary Diff when the controller has not supplied it", async () => {
    const { readDiff } = renderPanel({}, false);

    await waitFor(() => expect(readDiff).toHaveBeenCalledWith("session-a", "head"));
    expect(readDiff).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("+4")).toBeInTheDocument();
  });

  it("does not duplicate the controller summary request while its controlled value is loading", () => {
    const { readDiff } = renderPanel({ summary: undefined });

    expect(readDiff).not.toHaveBeenCalled();
  });

  it("expands and collapses every file Diff", async () => {
    const { readDiff } = renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "展开全部差异" }));
    await waitFor(() => expect(readDiff).toHaveBeenCalledTimes(4));
    for (const path of ["README.md", "src/index.ts", "new file.txt", "conflict.txt"]) {
      expect(screen.getByRole("button", { name: path, exact: true }))
        .toHaveAttribute("aria-expanded", "true");
    }

    fireEvent.click(screen.getByRole("button", { name: "折叠全部差异" }));
    expect(screen.getByRole("button", { name: "README.md" })).toHaveAttribute(
      "aria-expanded", "false",
    );
  });

  it("uses compact rounded glyphs for diff controls and file disclosure", () => {
    renderPanel();

    expect(screen.getByRole("button", { name: "展开全部差异" }).querySelector("path"))
      .toHaveAttribute("d", "M5 8V3m-2 2 2-2 2 2M5 12v5m-2-2 2 2 2-2M10 5h7M10 10h7M10 15h7");
    expect(screen.getByRole("button", { name: "README.md" }).querySelector(".git-file-disclosure-icon"))
      .toHaveAttribute("data-state", "closed");
  });

  it("loads expand-all file Diffs sequentially", async () => {
    const first = Promise.withResolvers<SessionGitDiff>();
    const readDiff = vi.fn((_: string, __: string, path?: string) => (
      path === "README.md" ? first.promise : Promise.resolve(fileDiff(path ?? "README.md"))
    ));
    renderPanel({ readDiff });

    fireEvent.click(screen.getByRole("button", { name: "展开全部差异" }));
    expect(readDiff).toHaveBeenCalledTimes(1);

    first.resolve(fileDiff("README.md"));
    await waitFor(() => expect(readDiff).toHaveBeenCalledTimes(4));
  });

  it("does not surface an incomplete-statistics hint when native stats report a binary file", () => {
    renderPanel({ summary: summaryDiff({ truncated: true, statsIncomplete: true }) });

    expect(screen.queryByText("统计不完整")).not.toBeInTheDocument();
    expect(screen.getByText("+4")).toBeInTheDocument();
  });

  it("keeps native statistics exact when only the rendered patch is truncated", () => {
    renderPanel({ summary: summaryDiff({ truncated: true, statsIncomplete: false }) });

    expect(screen.getByText("+4")).toBeInTheDocument();
    expect(screen.queryByText("统计不完整")).not.toBeInTheDocument();
  });

  it("shows entire task from session items instead of baseline changedFiles", async () => {
    const item = {
      id: "item-1",
      sessionId: "session-a",
      runId: "run-1",
      ordinal: 1,
      kind: "file_change",
      status: "completed",
      createdAt: 1,
      toolCall: {
        id: "tool-1",
        itemId: "item-1",
        modelStepIndex: 1,
        batchOrder: 0,
        providerCallId: "provider-1",
        toolName: "apply_patch",
        status: "completed",
        startedAt: 1,
        completedAt: 2,
        changeDiff: [
          "diff --git a/task.ts b/task.ts",
          "--- a/task.ts",
          "+++ b/task.ts",
          "@@ -1 +1 @@",
          "-old",
          "+new",
          "",
        ].join("\n"),
        baseSha256: "b".repeat(64),
      },
    };
    renderPanel({
      scope: "head",
      items: [item],
      latestRunId: "run-1",
    } as Partial<Parameters<typeof GitChangesPanel>[0]>);

    fireEvent.click(screen.getByRole("button", { name: "Diff 范围" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "整个任务" }));

    expect(await screen.findByText("task.ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Diff 范围" })).toHaveTextContent("整个任务");
    expect(screen.getByRole("region", { name: "修改" })).toHaveTextContent("task.ts");
    expect(screen.getByRole("button", { name: "task.ts" })).toHaveAttribute("aria-expanded", "true");
    // 与未提交同盒模型：无外层内边距嵌套、无行内类型图标，文件名 x 对齐
    expect(document.querySelector(".last-turn-changes .text-review-file-icon")).not.toBeInTheDocument();
    // 总数收到工具栏，与未提交同一位置
    await waitFor(() => {
      expect(document.querySelector(".git-changes-toolbar .git-review-stats")).toHaveTextContent("+1");
      expect(document.querySelector(".git-changes-toolbar .git-review-stats")).toHaveTextContent("-1");
    });
  });

  it("expands and collapses item files from the shared toolbar", async () => {
    const item = {
      id: "item-1",
      sessionId: "session-a",
      runId: "run-1",
      ordinal: 1,
      kind: "file_change",
      status: "completed",
      createdAt: 1,
      toolCall: {
        id: "tool-1",
        itemId: "item-1",
        modelStepIndex: 1,
        batchOrder: 0,
        providerCallId: "provider-1",
        toolName: "apply_patch",
        status: "completed",
        startedAt: 1,
        completedAt: 2,
        changeDiff: [
          "diff --git a/a.ts b/a.ts",
          "--- a/a.ts",
          "+++ b/a.ts",
          "@@ -1 +1 @@",
          "-old",
          "+new",
          "",
        ].join("\n"),
        baseSha256: "b".repeat(64),
      },
    };
    const item2 = {
      ...item,
      id: "item-2",
      toolCall: { ...item.toolCall, id: "tool-2", itemId: "item-2" },
    };
    renderPanel({
      scope: "head",
      items: [item, { ...item2, toolCall: { ...item2.toolCall, changeDiff: item.toolCall.changeDiff.replaceAll("a.ts", "b.ts") } }],
      latestRunId: "run-1",
    } as Partial<Parameters<typeof GitChangesPanel>[0]>);

    fireEvent.click(screen.getByRole("button", { name: "Diff 范围" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "最近一轮" }));

    expect(await screen.findByText("a.ts")).toBeInTheDocument();
    // 两文件默认折叠（与未提交一致），工具栏可展开全部
    expect(screen.getByRole("button", { name: "a.ts" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "展开全部差异" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "a.ts" })).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("button", { name: "b.ts" })).toHaveAttribute("aria-expanded", "true");
    });
    fireEvent.click(screen.getByRole("button", { name: "折叠全部差异" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "a.ts" })).toHaveAttribute("aria-expanded", "false");
    });
  });

  it("shows one useful empty state without a zero-file group", () => {
    const emptyStatus = {
      ...status,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictCount: 0,
      stagedFiles: [],
      unstagedFiles: [],
      untrackedFiles: [],
      conflictFiles: [],
    };
    renderPanel({
      scope: "head",
      status: emptyStatus,
      summary: summaryDiff({ scope: "head", changedFiles: [], additions: 0, deletions: 0 }),
    });

    expect(screen.queryByRole("region", { name: "整个任务" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("当前范围没有变更");
    expect(screen.getByRole("status")).toHaveTextContent("可以切换范围或刷新 Git 状态");
  });

  it("opens the exact selected path in the editor", async () => {
    const { openInEditor } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    await screen.findByText("old");

    expect(screen.queryByRole("button", { name: "暂存" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消暂存" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "丢弃" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "在编辑器中打开 README.md" }));
    await waitFor(() => expect(openInEditor).toHaveBeenCalledWith("session-a", "README.md"));
    expect(screen.getByRole("button", { name: "在工作区打开 README.md" })).toBeInTheDocument();
  });

  it("disables editor and workspace opening for repository files outside the mounted project folder and maps target root", async () => {
    const repositoryStatus = {
      ...status,
      stagedFiles: ["README.md", "packages/app/src/index.ts"],
      unstagedFiles: [],
      untrackedFiles: [],
      conflictFiles: [],
    };
    const repositoryGit = vi.fn<EidosRuntimeAPI["repositoryGit"]>(async (request) => {
      if (request.method === "session/gitStatus") return repositoryStatus;
      if (request.method === "session/gitDiff") {
        const path = request.parameters.path;
        return path ? fileDiff(path) : summaryDiff({
          changedFiles: repositoryStatus.stagedFiles,
          unifiedDiff: repositoryStatus.stagedFiles.map((entry) => fileDiff(entry).unifiedDiff).join("\n"),
        });
      }
      if (request.method === "review/listComments") return { comments: [] };
      throw new Error(`Unexpected repository request: ${request.method}`);
    });
    const openWorkspacePathInEditor = vi.fn().mockResolvedValue(undefined);
    const openFile = vi.fn();
    vi.stubGlobal("eidosRuntime", { repositoryGit, openWorkspacePathInEditor });
    render(
      <ArtifactProvider value={{ sessionId: "session-a", executionRoot: "/repo", openFile, openBrowser: vi.fn() }}>
        <GitChangesPanel
          sessionId="session-a"
          workspaceRoot="/repo"
          roots={[{ id: "repo", path: "/repo/packages/app", repositoryRoot: "/repo" }]}
          scope="head"
          status={status}
          loading={false}
          error={undefined}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
        />
      </ArtifactProvider>,
    );

    const outsideButton = await screen.findByRole("button", { name: "在编辑器中打开 README.md" });
    const outsideWorkspaceButton = screen.getByRole("button", { name: "在工作区打开 README.md" });
    const insideButton = screen.getByRole("button", {
      name: "在编辑器中打开 packages/app/src/index.ts",
    });
    const insideWorkspaceButton = screen.getByRole("button", {
      name: "在工作区打开 packages/app/src/index.ts",
    });
    expect(outsideButton).toBeDisabled();
    expect(outsideButton).toHaveAttribute("title", "文件位于项目添加的文件夹之外");
    expect(outsideWorkspaceButton).toBeDisabled();
    expect(insideButton).toBeEnabled();
    expect(insideWorkspaceButton).toBeEnabled();

    fireEvent.click(insideButton);
    await waitFor(() => expect(openWorkspacePathInEditor).toHaveBeenCalledWith(
      "session-a",
      "src/index.ts",
      "repo",
    ));
    fireEvent.click(insideWorkspaceButton);
    expect(openFile).toHaveBeenCalledWith("src/index.ts", { rootId: "repo" });
  });

  it("opens files in editor and workspace through every mounted folder of the selected checkout", async () => {
    const paths = ["src/main.ts", "tests/main.ts", "README.md"];
    const repositoryStatus = { ...status, stagedFiles: paths, unstagedFiles: [], untrackedFiles: [], conflictFiles: [] };
    const repositoryGit = vi.fn<EidosRuntimeAPI["repositoryGit"]>(async (request) => {
      if (request.method === "session/gitStatus") return repositoryStatus;
      if (request.method === "session/gitDiff") return summaryDiff({ changedFiles: paths });
      if (request.method === "review/listComments") return { comments: [] };
      throw new Error(`Unexpected repository request: ${request.method}`);
    });
    const openWorkspacePathInEditor = vi.fn().mockResolvedValue(undefined);
    const openFile = vi.fn();
    vi.stubGlobal("eidosRuntime", { repositoryGit, openWorkspacePathInEditor });
    render(
      <ArtifactProvider value={{ sessionId: "session-a", executionRoot: "/repo", openFile, openBrowser: vi.fn() }}>
        <GitChangesPanel
          sessionId="session-a"
          workspaceRoot="/repo"
          roots={[
            { id: "src", path: "/repo/src", repositoryRoot: "/repo" },
            { id: "tests", path: "/repo/tests", repositoryRoot: "/repo" },
            { id: "other", path: "/another-checkout", repositoryRoot: "/another-checkout" },
          ]}
          scope="head"
          status={status}
          loading={false}
          error={undefined}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
        />
      </ArtifactProvider>,
    );

    const sourceButton = await screen.findByRole("button", { name: "在编辑器中打开 src/main.ts" });
    const testButton = screen.getByRole("button", { name: "在编辑器中打开 tests/main.ts" });
    expect(sourceButton).toBeEnabled();
    expect(testButton).toBeEnabled();
    expect(screen.getByRole("button", { name: "在编辑器中打开 README.md" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "在工作区打开 README.md" })).toBeDisabled();
    fireEvent.click(sourceButton);
    fireEvent.click(testButton);
    await waitFor(() => {
      expect(openWorkspacePathInEditor).toHaveBeenCalledWith("session-a", "main.ts", "src");
      expect(openWorkspacePathInEditor).toHaveBeenCalledWith("session-a", "main.ts", "tests");
    });
    fireEvent.click(screen.getByRole("button", { name: "在工作区打开 src/main.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "在工作区打开 tests/main.ts" }));
    expect(openFile).toHaveBeenCalledWith("main.ts", { rootId: "src" });
    expect(openFile).toHaveBeenCalledWith("main.ts", { rootId: "tests" });
  });

  it("does not offer index or discard actions for a conflict", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "conflict.txt" }));

    expect(screen.queryByRole("button", { name: "暂存" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消暂存" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "丢弃" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在编辑器中打开 conflict.txt" })).toBeEnabled();
  });

  it("creates an inline comment from a Diff gutter and renders it as a widget", async () => {
    const { result, createComment } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    await screen.findByText("new");
    const gutters = result.container.querySelectorAll(".diff-gutter");
    fireEvent.click(gutters[gutters.length - 1]!);
    fireEvent.change(screen.getByRole("textbox", { name: "审阅评论" }), {
      target: { value: "Please add a test." },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加评论" }));

    await waitFor(() => expect(createComment).toHaveBeenCalledWith(
      "session-a",
      expect.objectContaining({
        path: "README.md",
        scope: "head",
        side: "new",
        line: 1,
        body: "Please add a test.",
        baseHead: "b".repeat(40),
        diffHash: "d".repeat(64),
      }),
      expect.any(String),
    ));
    expect(await screen.findByText("Please add a test.")).toBeInTheDocument();
  });

  it("sends only active comments through normal review feedback", async () => {
    const active: ReviewComment = {
      id: "comment-active",
      sessionId: "session-a",
      path: "README.md",
      scope: "head",
      side: "new",
      line: 1,
      body: "Add coverage.",
      baseHead: "b".repeat(40),
      diffHash: "d".repeat(64),
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    };
    const stale: ReviewComment = {
      ...active,
      id: "comment-stale",
      body: "Old feedback.",
      status: "stale",
    };
    const listComments = vi.fn().mockResolvedValue([active, stale]);
    const onSendReviewFeedback = vi.fn().mockResolvedValue(undefined);
    renderPanel({ listComments, onSendReviewFeedback, expanded: true });

    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    expect(await screen.findByText("Add coverage.")).toBeInTheDocument();
    expect(await screen.findByText("Old feedback.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送审阅意见" }));

    await waitFor(() => expect(onSendReviewFeedback).toHaveBeenCalledWith(
      "请处理以下审阅意见：\n"
      + "- README.md（新第 1 行）：Add coverage.",
    ));
  });

  it("does not show review feedback button when not expanded, and shows it when expanded", () => {
    const onSendReviewFeedback = vi.fn();
    const first = renderPanel({ onSendReviewFeedback, expanded: false });
    expect(screen.queryByRole("button", { name: "发送审阅意见" })).not.toBeInTheDocument();
    first.result.unmount();

    renderPanel({ onSendReviewFeedback, expanded: true });
    expect(screen.getByRole("button", { name: "发送审阅意见" })).toBeInTheDocument();
  });

  it("renders single-row toolbar with scope dropdown and no compareRef line", () => {
    const onScopeChange = vi.fn();
    const first = renderPanel({ onScopeChange, expanded: false });

    expect(screen.queryByRole("button", { name: "选择 Git 仓库" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Diff 范围" })).toHaveTextContent("未提交");
    expect(document.querySelector(".git-scope-dropdown-label")).toHaveTextContent("未提交");
    expect(screen.queryByTitle(/eidos\/a →/)).not.toBeInTheDocument();
    expect(document.querySelector(".git-review-compare")).not.toBeInTheDocument();
    first.result.unmount();

    // The full-width review lays every scope out as a segmented control.
    const second = renderPanel({ onScopeChange, expanded: true });
    expect(document.querySelector(".git-changes-panel--expanded")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Diff 范围" })).not.toBeInTheDocument();
    const scopes = screen.getByRole("radiogroup", { name: "Diff 范围" });
    expect(Array.from(scopes.querySelectorAll("[role='radio']")).map((option) => option.textContent)).toEqual(["未提交", "最近一轮", "整个任务"]);
    expect(screen.getByRole("radio", { name: "未提交" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "整个任务" }));
    expect(screen.getByRole("radio", { name: "整个任务" })).toHaveAttribute("aria-checked", "true");
    expect(onScopeChange).not.toHaveBeenCalled();
    second.result.unmount();
  });

  it("offers create branch in more options menu and excludes expand-all and refresh-git", () => {
    const onCreateBranch = vi.fn();
    renderPanel({ onCreateBranch, status: { ...status, dirty: false } });

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("menuitem", { name: /全部差异/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "刷新 Git 变更" })).not.toBeInTheDocument();

    const createBranchItem = screen.getByRole("menuitem", { name: "创建分支..." });
    expect(createBranchItem).toBeInTheDocument();
    fireEvent.click(createBranchItem);
    expect(onCreateBranch).toHaveBeenCalledTimes(1);
  });

  it("renders repository dropdown in the single-row toolbar when multiple repositories exist and hides it for a single repository", async () => {
    const repositoryGit = vi.fn().mockImplementation((request) => (
      request.method === "session/gitStatus" ? Promise.resolve(status) : Promise.resolve(summaryDiff())
    ));
    vi.stubGlobal("eidosRuntime", { repositoryGit });

    const single = renderPanel({
      roots: [{ id: "single-repo", path: "/single-repo", repositoryRoot: "/single-repo" }],
    });
    expect(screen.queryByRole("button", { name: "选择 Git 仓库" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Diff 范围" })).toBeInTheDocument();
    single.result.unmount();

    const multi = renderPanel({
      roots: [
        { id: "repo-a", path: "/projects/agentic-kit", repositoryRoot: "/projects/agentic-kit" },
        { id: "repo-b", path: "/projects/worktree-test", repositoryRoot: "/projects/worktree-test", shared: true },
      ],
    });
    const repoTrigger = screen.getByRole("button", { name: "选择 Git 仓库" });
    expect(repoTrigger).toBeInTheDocument();
    expect(repoTrigger).toHaveTextContent("agentic-kit");
    expect(screen.queryByText(/^仓库$/)).not.toBeInTheDocument();
    expect(document.querySelector(".git-repo-dropdown-label")).toHaveTextContent("agentic-kit");

    fireEvent.click(repoTrigger);
    expect(await screen.findByRole("menuitem", { name: "agentic-kit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "worktree-test · 共享" })).toBeInTheDocument();
    multi.result.unmount();
  });

  it("supports split diff toggle, syntax token highlighting, permanent open icons, dual gutter in expanded mode, and auto-generated commit messages without stage/discard actions", async () => {
    const suggestCommitMessage = vi.fn().mockResolvedValue({ message: "feat(src): update index.ts", source: "heuristic" as const });
    const stageSessionGit = vi.fn().mockResolvedValue(undefined);
    const commitSessionGit = vi.fn().mockResolvedValue({ head: "c".repeat(40), branch: status.branch, status, commit: "c".repeat(40) });
    vi.stubGlobal("eidosRuntime", {
      readSessionGitRemoteStatus: vi.fn().mockResolvedValue({
        branch: status.branch,
        remotes: [{ name: "origin" }],
        upstream: { remote: "origin", branch: status.branch ?? "main" },
        ahead: 0,
        behind: 0,
      }),
      readProjectGitContext: vi.fn().mockResolvedValue({
        gitAvailable: true,
        currentBranch: "main",
        head: status.head,
        branches: ["main", status.branch ?? "eidos/a"],
        dirty: true,
        changedFileCount: 4,
      }),
      stageSessionGit,
      commitSessionGit,
    });

    const { result } = renderPanel({
      suggestCommitMessage,
      modelId: "model-current",
      workflowOpenRequest: 1,
      expanded: true,
      readDiff: vi.fn().mockResolvedValue({
        ...fileDiff("src/index.ts"),
        unifiedDiff: [
          "diff --git a/src/index.ts b/src/index.ts",
          "--- a/src/index.ts",
          "+++ b/src/index.ts",
          "@@ -1 +1 @@",
          "-const value = 1;",
          "+const value = \"updated\";",
          "",
        ].join("\n"),
      }),
    });

    // File row exposes split directory/filename typography, file icon, and always-visible open buttons
    const indexButton = screen.getByRole("button", { name: "src/index.ts" });
    expect(indexButton.querySelector(".git-file-icon")).toBeInTheDocument();
    expect(indexButton.querySelector(".git-file-dir")).toHaveTextContent("src/");
    expect(indexButton.querySelector(".git-file-name")).toHaveTextContent("index.ts");
    expect(screen.getByRole("button", { name: "在编辑器中打开 src/index.ts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在工作区打开 src/index.ts" })).toBeInTheDocument();

    // Expanded unified view uses dual line-number columns
    fireEvent.click(indexButton);
    await waitFor(() => {
      expect(document.querySelector(".git-diff-unified--dual")).toBeInTheDocument();
      expect(document.querySelector(".diff-token--keyword")).toBeInTheDocument();
      expect(document.querySelector(".diff-token--string")).toBeInTheDocument();
    });

    // No per-file or per-hunk stage/unstage/discard controls
    expect(screen.queryByRole("button", { name: /^暂存/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^取消暂存/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^丢弃/ })).not.toBeInTheDocument();

    // Switch to Split Diff view
    fireEvent.click(screen.getByRole("button", { name: "分栏" }));
    await waitFor(() => {
      expect(document.querySelector(".git-diff-split")).toBeInTheDocument();
    });

    // Commit dialog shows diff +/- stats, omits standalone generate button, and auto-generates when message is empty
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(screen.queryByRole("button", { name: "生成提交信息" })).not.toBeInTheDocument();
    expect(dialog.querySelector(".git-workflow-diff-stats")).toHaveTextContent("+4-4");
    fireEvent.click(screen.getByRole("button", { name: "提交", exact: true }));
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
    await waitFor(() => expect(suggestCommitMessage).toHaveBeenCalledWith("session-a", false, "model-current"));
    await waitFor(() => expect(commitSessionGit).toHaveBeenCalledWith(
      "session-a", "feat(src): update index.ts", expect.any(String),
    ));

    localStorage.removeItem("eidos.gitDiffViewType");
    result.unmount();
  });

  it("uses compact single-column gutter and hides split toggle when not expanded", async () => {
    renderPanel({ expanded: false });
    expect(screen.queryByRole("button", { name: "分栏" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "src/index.ts" }));
    await waitFor(() => {
      expect(document.querySelector(".git-diff-unified")).toBeInTheDocument();
      expect(document.querySelector(".git-diff-unified--dual")).not.toBeInTheDocument();
    });
  });

  it("places LastTurnChanges empty state inside .git-review-files container", () => {
    renderPanel({ items: [], latestRunId: "run-empty" });
    fireEvent.click(screen.getByRole("button", { name: "Diff 范围" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "最近一轮" }));
    const filesContainer = document.querySelector(".last-turn-changes .git-review-files");
    expect(filesContainer).toBeInTheDocument();
    expect(filesContainer?.querySelector(".text-review-empty")).toBeInTheDocument();
  });

  describe("file row context menu", () => {
    function renderContextPanel(options: {
      workspaceMutationDisabled?: boolean;
      items?: Item[];
      latestRunId?: string;
    } = {}) {
      const readDiff = vi.fn((_: string, __: string, path?: string) => (
        Promise.resolve(path ? fileDiff(path) : summaryDiff())
      ));
      const openInEditor = vi.fn().mockResolvedValue(undefined);
      const openFile = vi.fn();
      const showInFinder = vi.fn().mockResolvedValue(undefined);
      const showToast = vi.fn();
      const stageFiles = vi.fn().mockResolvedValue({ ...status, observedAt: 2 });
      const unstageFiles = vi.fn().mockResolvedValue({ ...status, observedAt: 2 });
      const discardFiles = vi.fn().mockResolvedValue({ ...status, observedAt: 2 });
      const onRefresh = vi.fn();
      const onAddReference = vi.fn();
      const prepareInput = vi.fn().mockResolvedValue({
        id: "ref-1",
        kind: "file",
        label: "index.ts",
        source: "/workspace/src/index.ts",
        sha256: "b".repeat(64),
        status: "content",
        size: 10,
      });
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", {
        ...navigator,
        clipboard: { writeText },
      });
      vi.stubGlobal("eidosRuntime", { prepareInput });

      const result = render(
        <InputContextProvider
          sessionId="session-a"
          workspaceRoot="/workspace"
          ready={true}
          onAdd={onAddReference}
          onSettings={vi.fn()}
          onNavigateToSession={vi.fn()}
        >
          <ArtifactProvider
            value={{
              sessionId: "session-a",
              executionRoot: "/workspace",
              openFile,
              openBrowser: vi.fn(),
              showInFinder,
              showToast,
            }}
          >
            <GitChangesPanel
              sessionId="session-a"
              workspaceRoot="/workspace"
              scope="head"
              status={status}
              summary={summaryDiff()}
              loading={false}
              error={undefined}
              onScopeChange={vi.fn()}
              onRefresh={onRefresh}
              readDiff={readDiff}
              openInEditor={openInEditor}
              stageFiles={stageFiles}
              unstageFiles={unstageFiles}
              discardFiles={discardFiles}
              workspaceMutationDisabled={options.workspaceMutationDisabled}
              items={options.items}
              latestRunId={options.latestRunId}
            />
          </ArtifactProvider>
        </InputContextProvider>,
      );

      return {
        result,
        readDiff,
        openInEditor,
        openFile,
        showInFinder,
        showToast,
        stageFiles,
        unstageFiles,
        discardFiles,
        onRefresh,
        prepareInput,
        onAddReference,
        writeText,
      };
    }

    it("stages an unstaged file from right-click context menu and highlights the row", async () => {
      const { stageFiles, onRefresh } = renderContextPanel();
      const fileButton = screen.getByRole("button", { name: "src/index.ts" });
      const header = fileButton.closest("header")!;

      fireEvent.contextMenu(header, { clientX: 120, clientY: 160 });
      expect(header).toHaveClass("is-context-active");

      const menu = screen.getByRole("menu", { name: "文件审查操作：src/index.ts" });
      expect(within(menu).getByRole("menuitem", { name: "暂存更改" })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "放弃更改…" })).toBeInTheDocument();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "暂存更改" }));
      await waitFor(() => {
        expect(stageFiles).toHaveBeenCalledWith("session-a", ["src/index.ts"], expect.any(String));
        expect(onRefresh).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(header).not.toHaveClass("is-context-active");
    });

    it("unstages a staged file and omits direct discard option", async () => {
      const { unstageFiles, onRefresh } = renderContextPanel();
      const header = screen.getByRole("button", { name: "README.md" }).closest("header")!;

      fireEvent.contextMenu(header, { clientX: 100, clientY: 120 });
      const menu = screen.getByRole("menu", { name: "文件审查操作：README.md" });
      expect(within(menu).getByRole("menuitem", { name: "取消暂存" })).toBeInTheDocument();
      expect(within(menu).queryByRole("menuitem", { name: "放弃更改…" })).not.toBeInTheDocument();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "取消暂存" }));
      await waitFor(() => {
        expect(unstageFiles).toHaveBeenCalledWith("session-a", ["README.md"], expect.any(String));
        expect(onRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("requires destructive confirmation before discarding tracked changes or deleting untracked files", async () => {
      const { discardFiles, onRefresh } = renderContextPanel();

      // Tracked file discard: cancel first, then confirm
      const trackedHeader = screen.getByRole("button", { name: "src/index.ts" }).closest("header")!;
      fireEvent.contextMenu(trackedHeader);
      fireEvent.click(screen.getByRole("menuitem", { name: "放弃更改…" }));

      const trackedDialog = screen.getByRole("alertdialog", { name: "放弃更改？" });
      expect(trackedDialog).toBeInTheDocument();
      await waitFor(() => {
        expect(within(trackedDialog).getByRole("button", { name: "取消" })).toHaveFocus();
      });
      fireEvent.click(within(trackedDialog).getByRole("button", { name: "取消" }));
      expect(discardFiles).not.toHaveBeenCalled();

      // Untracked file delete: omits Copy Diff, warns about permanent delete
      const untrackedHeader = screen.getByRole("button", { name: "new file.txt" }).closest("header")!;
      fireEvent.contextMenu(untrackedHeader);
      const untrackedMenu = screen.getByRole("menu", { name: "文件审查操作：new file.txt" });
      expect(within(untrackedMenu).getByRole("menuitem", { name: "暂存文件" })).toBeInTheDocument();
      expect(within(untrackedMenu).queryByRole("menuitem", { name: "复制 Diff" })).not.toBeInTheDocument();

      fireEvent.click(within(untrackedMenu).getByRole("menuitem", { name: "删除未跟踪文件…" }));
      const untrackedDialog = screen.getByRole("alertdialog", { name: "删除未跟踪文件？" });
      expect(untrackedDialog).toHaveTextContent("new file.txt");
      fireEvent.click(within(untrackedDialog).getByRole("button", { name: "永久删除" }));

      await waitFor(() => {
        expect(discardFiles).toHaveBeenCalledWith("session-a", ["new file.txt"], expect.any(String));
        expect(onRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("offers mark-resolved on conflicted files without discard or copy-diff", async () => {
      const { stageFiles, onRefresh } = renderContextPanel();
      const conflictHeader = screen.getByRole("button", { name: "conflict.txt" }).closest("header")!;

      fireEvent.contextMenu(conflictHeader);
      const menu = screen.getByRole("menu", { name: "文件审查操作：conflict.txt" });
      expect(within(menu).getByRole("menuitem", { name: "标记为已解决" })).toBeInTheDocument();
      expect(within(menu).queryByRole("menuitem", { name: "放弃更改…" })).not.toBeInTheDocument();
      expect(within(menu).queryByRole("menuitem", { name: "复制 Diff" })).not.toBeInTheDocument();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "标记为已解决" }));
      await waitFor(() => {
        expect(stageFiles).toHaveBeenCalledWith("session-a", ["conflict.txt"], expect.any(String));
        expect(onRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("opens the same menu from row more button and handles copy, reveal, and quote-to-chat actions", async () => {
      const { writeText, readDiff, showInFinder, prepareInput, onAddReference } = renderContextPanel();

      fireEvent.click(screen.getByRole("button", { name: "更多文件操作 src/index.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "复制相对路径" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("src/index.ts"));

      fireEvent.click(screen.getByRole("button", { name: "更多文件操作 src/index.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "复制绝对路径" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("/workspace/src/index.ts"));

      fireEvent.click(screen.getByRole("button", { name: "更多文件操作 src/index.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "复制 Diff" }));
      await waitFor(() => {
        expect(readDiff).toHaveBeenCalledWith("session-a", "head", "src/index.ts");
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining("diff --git a/src/index.ts b/src/index.ts"));
      });

      fireEvent.click(screen.getByRole("button", { name: "更多文件操作 src/index.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: revealFileLabel }));
      await waitFor(() => expect(showInFinder).toHaveBeenCalledWith("/workspace/src/index.ts"));

      fireEvent.click(screen.getByRole("button", { name: "更多文件操作 src/index.ts" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "引用到对话" }));
      await waitFor(() => {
        expect(prepareInput).toHaveBeenCalledWith(expect.objectContaining({
          kind: "file",
          source: "/workspace/src/index.ts",
        }));
        expect(onAddReference).toHaveBeenCalledTimes(1);
      });
    });

    it("disables Git mutation menu items while an Agent run is active", () => {
      renderContextPanel({ workspaceMutationDisabled: true });
      const header = screen.getByRole("button", { name: "src/index.ts" }).closest("header")!;
      fireEvent.contextMenu(header);

      const menu = screen.getByRole("menu", { name: "文件审查操作：src/index.ts" });
      expect(within(menu).getByRole("menuitem", { name: "暂存更改" })).toBeDisabled();
      expect(within(menu).getByRole("menuitem", { name: "放弃更改…" })).toBeDisabled();
      expect(within(menu).getByRole("menuitem", { name: "复制相对路径" })).toBeEnabled();
      expect(within(menu).getByRole("menuitem", { name: "在工作区中打开" })).toBeEnabled();
    });

    it("provides non-mutating file actions in LastTurnChanges without Git stage or discard items", async () => {
      const item: Item = {
        id: "item-1",
        sessionId: "session-a",
        runId: "run-1",
        ordinal: 1,
        kind: "file_change",
        status: "completed",
        createdAt: 1,
        toolCall: {
          id: "tool-1",
          itemId: "item-1",
          modelStepIndex: 1,
          batchOrder: 0,
          providerCallId: "provider-1",
          toolName: "apply_patch",
          status: "completed",
          startedAt: 1,
          completedAt: 2,
          changeDiff: fileDiff("src/index.ts").unifiedDiff,
          baseSha256: "b".repeat(64),
        },
      };
      const { writeText } = renderContextPanel({ items: [item], latestRunId: "run-1" });

      fireEvent.click(screen.getByRole("button", { name: "Diff 范围" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "最近一轮" }));

      const header = screen.getByRole("button", { name: "src/index.ts" }).closest("header")!;
      fireEvent.contextMenu(header);

      const menu = screen.getByRole("menu", { name: "文件审查操作：src/index.ts" });
      expect(within(menu).queryByRole("menuitem", { name: "暂存更改" })).not.toBeInTheDocument();
      expect(within(menu).queryByRole("menuitem", { name: "放弃更改…" })).not.toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "在工作区中打开" })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "复制 Diff" })).toBeInTheDocument();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "复制 Diff" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("diff --git a/src/index.ts")));
    });
  });
});
