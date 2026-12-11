import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { GitCommitJobsContext, useGitCommitJobs, type GitCommitJobNotify } from "../app/useGitCommitJobs.js";

import type {
  GitMergeResult,
  GitRemoteStatus,
  ProjectGitContext,
  SessionGitCommitResult,
  SessionGitStatus,
} from "../contracts.js";
import { GitWorkflowControls } from "./GitWorkflowControls.js";


const status: SessionGitStatus = {
  worktreeId: "worktree-a",
  branch: "feature/review",
  head: "b".repeat(40),
  baseRef: "main",
  baseCommit: "a".repeat(40),
  dirty: true,
  stagedCount: 1,
  unstagedCount: 1,
  untrackedCount: 0,
  conflictCount: 0,
  stagedFiles: ["README.md"],
  unstagedFiles: ["src/index.ts"],
  untrackedFiles: [],
  conflictFiles: [],
  observedAt: 1,
};

const remote: GitRemoteStatus = {
  branch: "feature/review",
  remotes: [{ name: "origin" }],
  upstream: { remote: "origin", branch: "feature/review" },
  ahead: 2,
  behind: 1,
};

const branches: ProjectGitContext = {
  gitAvailable: true,
  currentBranch: "main",
  head: "b".repeat(40),
  branches: ["main", "feature/review", "release"],
  dirty: true,
  changedFileCount: 2,
};

function renderControls(overrides: Partial<Parameters<typeof GitWorkflowControls>[0]> = {}) {
  const readRemoteStatus = vi.fn().mockResolvedValue(remote);
  const readProjectGitContext = vi.fn().mockResolvedValue(branches);
  const commit = vi.fn().mockResolvedValue({ head: "c".repeat(40) } as SessionGitCommitResult);
  const suggestCommitMessage = vi.fn().mockResolvedValue({
    message: "feat: auto generated commit",
    source: "heuristic" as const,
  });
  const stage = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue({ ...remote, remote: "origin", head: status.head });
  const pull = vi.fn().mockResolvedValue({ ...remote, remote: "origin", head: status.head, status });
  const push = vi.fn().mockResolvedValue({ ...remote, remote: "origin", head: status.head, status });
  const merge = vi.fn().mockResolvedValue({
    head: status.head, branch: status.branch, status,
    operationState: "none", conflictFiles: [],
  } satisfies GitMergeResult);
  const mergeAbort = vi.fn().mockResolvedValue(undefined);
  const rebase = vi.fn().mockResolvedValue(undefined);
  const rebaseContinue = vi.fn().mockResolvedValue(undefined);
  const rebaseAbort = vi.fn().mockResolvedValue(undefined);
  const onRefresh = vi.fn();
  const result = render(
    <GitWorkflowControls
      sessionId="session-a"
      workspaceRoot="/workspace"
      status={status}
      disabled={false}
      onRefresh={onRefresh}
      readRemoteStatus={readRemoteStatus}
      readProjectGitContext={readProjectGitContext}
      commit={commit}
      suggestCommitMessage={suggestCommitMessage}
      stage={stage}
      fetch={fetch}
      pull={pull}
      push={push}
      merge={merge}
      mergeAbort={mergeAbort}
      rebase={rebase}
      rebaseContinue={rebaseContinue}
      rebaseAbort={rebaseAbort}
      {...overrides}
    />,
  );
  return {
    result,
    readRemoteStatus, readProjectGitContext, commit, suggestCommitMessage, stage, fetch, pull, push,
    merge, mergeAbort, rebase, rebaseContinue, rebaseAbort, onRefresh,
  };
}

function openWorkflow() {
  fireEvent.click(screen.getByText("提交或推送"));
}

describe("GitWorkflowControls", () => {
  it('allows metadata operations during a Run and disables worktree changes', async () => {
    renderControls({workspaceMutationDisabled: true, openRequest: 1});
    expect(await screen.findByRole('dialog', {name: '提交和推送'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: '提交', exact: true})).toBeEnabled();
    expect(screen.getByRole('button', {name: '提交并推送'})).toBeEnabled();
    fireEvent.click(screen.getByRole('button', {name: '更多'}));
    await waitFor(() => expect(screen.getByRole('button', {name: '获取'})).toBeEnabled());
    expect(screen.getByRole('button', {name: '推送'})).toBeEnabled();
    expect(screen.getByRole('button', {name: '拉取'})).toBeDisabled();
    expect(screen.getByRole("button", { name: "合并" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "变基" })).toBeDisabled();
  });

  it("hides remote and branch integration actions under 更多 until expanded and omits generate button", async () => {
    renderControls({
      openRequest: 1,
      diffSummary: {
        scope: "head",
        compareRef: null,
        baseCommit: "a".repeat(40),
        head: status.head,
        dirty: true,
        changedFiles: ["README.md", "src/index.ts"],
        unifiedDiff: "",
        diffHash: "d".repeat(64),
        truncated: false,
        additions: 1360,
        deletions: 216,
        statsIncomplete: false,
        fileStats: [
          { path: "README.md", additions: 420, deletions: 68, statsIncomplete: false },
          { path: "src/index.ts", additions: 940, deletions: 148, statsIncomplete: false },
        ],
        observedAt: 1,
      },
    });

    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(screen.queryByRole("button", { name: "生成提交信息" })).not.toBeInTheDocument();
    expect(screen.getByText("+1360")).toBeInTheDocument();
    expect(screen.getByText("-216")).toBeInTheDocument();

    const moreButton = screen.getByRole("button", { name: "更多" });
    expect(moreButton).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("git-workflow-more-panel")).toHaveAttribute("inert");
    expect(dialog.querySelector(".git-workflow-more-panel")).not.toHaveClass("is-open");

    fireEvent.click(screen.getByRole("switch", { name: "包含未暂存的更改" }));
    expect(screen.getByText("+420")).toBeInTheDocument();
    expect(screen.getByText("-68")).toBeInTheDocument();

    fireEvent.click(moreButton);
    expect(moreButton).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById("git-workflow-more-panel")).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "获取" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "合并" })).toBeInTheDocument();
  });

  it("closes at once, stages first and commits with a message from the current model", async () => {
    const { suggestCommitMessage, stage, commit, push } = renderControls({
      openRequest: 1, modelId: "model-current",
    });
    await screen.findByRole("dialog", { name: "提交和推送" });

    fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));

    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
    expect(await screen.findByText(
      "已提交并推送到 origin/feature/review：feat: auto generated commit",
    )).toBeInTheDocument();
    expect(stage).toHaveBeenCalledWith("session-a", ["src/index.ts"], expect.any(String));
    expect(suggestCommitMessage).toHaveBeenCalledWith("session-a", false, "model-current");
    expect(commit).toHaveBeenCalledWith(
      "session-a", "feat: auto generated commit", expect.any(String),
    );
    expect(push).toHaveBeenCalledWith("session-a", expect.any(String));
    // Staging before the model call freezes the commit at the moment of the click.
    expect(stage.mock.invocationCallOrder[0]!)
      .toBeLessThan(suggestCommitMessage.mock.invocationCallOrder[0]!);
  });

  it("reports a failed commit through the global toast and restores the draft without an inline dialog error", async () => {
    const commit = vi.fn()
      .mockRejectedValueOnce(new Error("EIDOS_RUNTIME_ERROR:GIT_IDENTITY_UNAVAILABLE"))
      .mockResolvedValueOnce({ head: "c".repeat(40) } as SessionGitCommitResult);
    renderControls({ openRequest: 1, commit });
    await screen.findByRole("dialog", { name: "提交和推送" });
    fireEvent.change(screen.getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Keep this draft" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交", exact: true }));

    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
    const reason = "提交失败：Git commit identity 不可用。请配置 user.name 和 user.email。";
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveClass("app-toast", "app-toast--error");
    expect(alert).toHaveTextContent(reason);

    openWorkflow();
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(within(dialog).getByRole("textbox", { name: "提交信息" })).toHaveValue("Keep this draft");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog.querySelector(".field-error")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "提交", exact: true }));
    expect(await screen.findByText("已提交到 feature/review")).toBeInTheDocument();
    // A definite failure starts a new operation.
    expect(commit.mock.calls[1]![2]).not.toBe(commit.mock.calls[0]![2]);
  });

  it("restores the generated message and replays the commit after an unknown outcome", async () => {
    const commit = vi.fn()
      .mockRejectedValueOnce(new Error("Runtime request timed out: session/gitCommit"))
      .mockResolvedValueOnce({ head: "c".repeat(40) } as SessionGitCommitResult);
    const { suggestCommitMessage } = renderControls({ openRequest: 1, commit });
    await screen.findByRole("dialog", { name: "提交和推送" });

    fireEvent.click(screen.getByRole("button", { name: "提交", exact: true }));
    expect(await screen.findByText("提交结果未知：操作失败，请稍后重试。")).toBeInTheDocument();

    openWorkflow();
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(within(dialog).getByRole("textbox", { name: "提交信息" }))
      .toHaveValue("feat: auto generated commit");
    fireEvent.click(within(dialog).getByRole("button", { name: "提交", exact: true }));

    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
    expect(commit.mock.calls[1]![2]).toBe(commit.mock.calls[0]![2]);
    expect(suggestCommitMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the commit and reports when only the push fails", async () => {
    const push = vi.fn().mockRejectedValue(new Error("EIDOS_RUNTIME_ERROR:GIT_REMOTE_BEHIND"));
    renderControls({ openRequest: 1, push });
    await screen.findByRole("dialog", { name: "提交和推送" });
    fireEvent.change(screen.getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Ship it" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));

    expect(await screen.findByText("已提交，推送失败：本地分支落后于 Remote。请先 Pull。"))
      .toBeInTheDocument();
    openWorkflow();
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(within(dialog).getByRole("textbox", { name: "提交信息" })).toHaveValue("");
  });

  it("shows progress and blocks a second submission while a job runs", async () => {
    let finishCommit!: (result: SessionGitCommitResult) => void;
    const commit = vi.fn(() => new Promise<SessionGitCommitResult>((resolve) => { finishCommit = resolve; }));
    renderControls({ openRequest: 1, commit });
    await screen.findByRole("dialog", { name: "提交和推送" });
    fireEvent.change(screen.getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Slow commit" },
    });

    fireEvent.click(screen.getByRole("button", { name: "提交", exact: true }));
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    const trigger = screen.getByRole("button", { name: "提交或推送" });
    expect(trigger).toHaveAttribute("aria-busy", "true");

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(within(dialog).getByRole("button", { name: "提交", exact: true })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "提交并推送" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "关闭提交和推送" })).toBeEnabled();

    await act(async () => finishCommit({ head: "c".repeat(40) } as SessionGitCommitResult));
    expect(await screen.findByText("已提交到 feature/review")).toBeInTheDocument();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(trigger).not.toHaveAttribute("aria-busy");
  });

  it("pushes from 更多 in the background", async () => {
    const { push } = renderControls({ openRequest: 1 });
    await screen.findByRole("dialog", { name: "提交和推送" });
    fireEvent.click(screen.getByRole("button", { name: "更多" }));

    fireEvent.click(await screen.findByRole("button", { name: "推送" }));

    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
    expect(await screen.findByText("已推送到 origin/feature/review")).toBeInTheDocument();
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("keeps a shared job running after the dialog that started it unmounts", async () => {
    let finishCommit!: (result: SessionGitCommitResult) => void;
    const commit = vi.fn(() => new Promise<SessionGitCommitResult>((resolve) => { finishCommit = resolve; }));
    const notify = vi.fn<GitCommitJobNotify>();
    const props: ComponentProps<typeof GitWorkflowControls> = {
      sessionId: "session-a",
      workspaceRoot: "/workspace",
      status,
      disabled: false,
      onRefresh: vi.fn(),
      readRemoteStatus: vi.fn().mockResolvedValue(remote),
      readProjectGitContext: vi.fn().mockResolvedValue(branches),
      commit,
      stage: vi.fn().mockResolvedValue(undefined),
    };
    function Harness({ showDialog }: { showDialog: boolean }) {
      const jobs = useGitCommitJobs(notify);
      return (
        <GitCommitJobsContext.Provider value={jobs}>
          {showDialog && <GitWorkflowControls {...props} dialogOnly openRequest={1} />}
          <GitWorkflowControls {...props} compact />
        </GitCommitJobsContext.Provider>
      );
    }
    const { rerender } = render(<Harness showDialog />);
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Outlive the dialog" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交", exact: true }));
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));

    const pill = screen.getByRole("button", { name: "提交或推送" });
    expect(pill).toHaveAttribute("aria-busy", "true");
    rerender(<Harness showDialog={false} />);
    await act(async () => finishCommit({ head: "c".repeat(40) } as SessionGitCommitResult));

    expect(notify).toHaveBeenCalledWith("已提交到 feature/review", "success");
    expect(pill).not.toHaveAttribute("aria-busy");
  });

  it("opens the workflow without a navigation arrow", () => {
    renderControls();

    expect(screen.getByRole("button", { name: "提交或推送" }).querySelector("svg"))
      .not.toBeInTheDocument();
  });

  it("opens the centered commit and push dialog from an external request", async () => {
    renderControls({ openRequest: 1 });

    expect(await screen.findByRole("dialog", { name: "提交和推送" })).toBeInTheDocument();
  });

  it("grows the dialog from its button as an undimmed popover", async () => {
    renderControls({ compact: true, expanded: true });
    const trigger = screen.getByRole("button", { name: "提交或推送" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
      { top: 40, bottom: 68, left: 600, right: 700, width: 100, height: 28, x: 600, y: 40, toJSON: () => ({}) } as DOMRect,
    );
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(dialog).toHaveClass("git-workflow-dialog--anchored");
    expect(dialog.style.top).toBe("76px");
    expect(dialog.style.right).toBe(`${window.innerWidth - 700}px`);
    expect(dialog.closest(".modal-backdrop")).toHaveClass("git-workflow-modal-backdrop--anchored");
  });

  it("keeps the dialog centered when opened without a visible button", async () => {
    renderControls({ openRequest: 1, dialogOnly: true });
    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    expect(dialog).not.toHaveClass("git-workflow-dialog--anchored");
  });

  it("portals the dialog to document body so dock stacking contexts cannot clip it", async () => {
    const { result } = renderControls({ openRequest: 1 });

    const dialog = await screen.findByRole("dialog", { name: "提交和推送" });
    const backdrop = dialog.closest(".modal-backdrop");
    expect(backdrop).toBeInTheDocument();
    expect(backdrop?.parentElement).toBe(document.body);
    expect(result.container.contains(dialog)).toBe(false);
  });

  it("renders dialog-only global mode without a trigger button", async () => {
    renderControls({ dialogOnly: true, openRequest: 1 });

    expect(await screen.findByRole("dialog", { name: "提交和推送" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "提交或推送" })).not.toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "提交和推送" });
    expect(dialog.closest(".modal-backdrop")?.parentElement).toBe(document.body);
  });

  it("notifies onClose and closes when the close button is clicked", async () => {
    const onClose = vi.fn();
    renderControls({ dialogOnly: true, openRequest: 1, onClose });

    const closeButton = await screen.findByRole("button", { name: "关闭提交和推送" });
    fireEvent.click(closeButton);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
  });

  it("closes when openRequest is reset to 0 and ignores duplicate openRequest ID", async () => {
    const onClose = vi.fn();
    const { result } = renderControls({ dialogOnly: true, openRequest: 1, onClose });
    expect(await screen.findByRole("dialog", { name: "提交和推送" })).toBeInTheDocument();

    result.rerender(
      <GitWorkflowControls
        sessionId="session-a"
        workspaceRoot="/workspace"
        status={{
          worktreeId: null,
          branch: "main",
          head: "a".repeat(40),
          baseRef: null,
          baseCommit: null,
          dirty: true,
          stagedCount: 1,
          unstagedCount: 1,
          untrackedCount: 1,
          conflictCount: 0,
          stagedFiles: ["staged.txt"],
          unstagedFiles: ["unstaged.txt"],
          untrackedFiles: ["untracked.txt"],
          conflictFiles: [],
          observedAt: 1,
        }}
        disabled={false}
        onRefresh={vi.fn()}
        dialogOnly
        openRequest={0}
      />,
    );
    expect(screen.queryByRole("dialog", { name: "提交和推送" })).not.toBeInTheDocument();
  });

  it("includes unstaged files before committing and can push the new commit", async () => {
    const { stage, commit, push } = renderControls();
    openWorkflow();
    fireEvent.change(screen.getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Include all changes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));

    await waitFor(() => expect(stage).toHaveBeenCalledWith(
      "session-a", ["src/index.ts"], expect.any(String),
    ));
    await waitFor(() => expect(commit).toHaveBeenCalledWith(
      "session-a", "Include all changes", expect.any(String),
    ));
    await waitFor(() => expect(push).toHaveBeenCalledWith("session-a", expect.any(String)));
  });

  it("shows branch, upstream and ahead/behind observation", async () => {
    renderControls();

    expect(await screen.findByText("origin/feature/review")).toBeInTheDocument();
    expect(screen.getByText("↑2 ↓1")).toBeInTheDocument();
    expect(screen.getByText("feature/review")).toBeInTheDocument();
  });

  it("switches a Local branch through the typed callback", async () => {
    const switchBranch = vi.fn().mockResolvedValue({
      head: status.head,
      branch: "main",
      status: { ...status, worktreeId: null, branch: "main" },
    });
    renderControls({
      status: { ...status, worktreeId: null, branch: "feature/review" },
      switchBranch,
    });

    const selector = await screen.findByRole("combobox", { name: "当前本地分支" });
    fireEvent.change(selector, { target: { value: "main" } });

    await waitFor(() => expect(switchBranch).toHaveBeenCalledWith(
      "session-a", "main", expect.any(String),
    ));
  });

  it("commits only the already staged changes", async () => {
    const { commit, stage, onRefresh } = renderControls();
    openWorkflow();
    fireEvent.click(screen.getByRole("switch", { name: "包含未暂存的更改" }));
    fireEvent.change(screen.getByRole("textbox", { name: "提交信息" }), {
      target: { value: "Add review controls" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    await waitFor(() => expect(commit).toHaveBeenCalledWith(
      "session-a", "Add review controls", expect.any(String),
    ));
    expect(stage).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalled();
  });

  it("runs fetch, pull and push through typed APIs", async () => {
    const { fetch, pull, push } = renderControls();
    openWorkflow();

    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(await screen.findByRole("button", { name: "获取" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("session-a", expect.any(String)));
    fireEvent.click(screen.getByRole("button", { name: "拉取" }));
    await waitFor(() => expect(pull).toHaveBeenCalledWith("session-a", expect.any(String)));
    fireEvent.click(screen.getByRole("button", { name: "推送" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("session-a", expect.any(String)));
  });

  it("creates a new operationId after a terminal Git failure", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("EIDOS_RUNTIME_ERROR:GIT_REMOTE_FAILED"))
      .mockResolvedValueOnce({ ...remote, remote: "origin", head: status.head });
    renderControls({ fetch });
    openWorkflow();

    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(await screen.findByRole("button", { name: "获取" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "获取" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    expect(fetch.mock.calls[1]![1]).not.toBe(fetch.mock.calls[0]![1]);
  });

  it("keeps operationId while the operation is still in progress", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("EIDOS_RUNTIME_ERROR:OPERATION_IN_PROGRESS"))
      .mockRejectedValueOnce(new Error("EIDOS_RUNTIME_ERROR:OPERATION_IN_PROGRESS"));
    renderControls({ fetch });
    openWorkflow();

    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(await screen.findByRole("button", { name: "获取" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "获取" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    expect(fetch.mock.calls[1]![1]).toBe(fetch.mock.calls[0]![1]);
  });

  it("creates a new operationId after an uncertain outcome", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("EIDOS_RUNTIME_ERROR:GIT_REMOTE_OUTCOME_UNCERTAIN"))
      .mockResolvedValueOnce({ ...remote, remote: "origin", head: status.head });
    renderControls({ fetch });
    openWorkflow();

    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(await screen.findByRole("button", { name: "获取" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "获取" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    expect(fetch.mock.calls[1]![1]).not.toBe(fetch.mock.calls[0]![1]);
  });

  it("uses observed branches as merge and rebase targets", async () => {
    const { merge, rebase } = renderControls();
    openWorkflow();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const selector = await screen.findByRole("combobox", { name: "合并或变基目标分支" });
    expect(selector).toHaveTextContent("main");
    expect(selector).toHaveTextContent("release");
    expect(selector).not.toHaveTextContent("feature/review");

    fireEvent.change(selector, { target: { value: "release" } });
    fireEvent.click(screen.getByRole("button", { name: "合并" }));
    await waitFor(() => expect(merge).toHaveBeenCalledWith(
      "session-a", "release", expect.any(String),
    ));
    fireEvent.click(screen.getByRole("button", { name: "变基" }));
    await waitFor(() => expect(rebase).toHaveBeenCalledWith(
      "session-a", "release", expect.any(String),
    ));
  });

  it("shows conflict continuation controls from the observed operation result", async () => {
    const conflict = {
      head: status.head,
      branch: status.branch,
      status: { ...status, conflictCount: 1, conflictFiles: ["conflict.txt"] },
      operationState: "rebase" as const,
      conflictFiles: ["conflict.txt"],
    };
    const rebase = vi.fn().mockResolvedValue(conflict);
    const rebaseContinue = vi.fn().mockResolvedValue({ ...conflict, operationState: "none" });
    const rebaseAbort = vi.fn().mockResolvedValue({ ...conflict, operationState: "none" });
    renderControls({ rebase, rebaseContinue, rebaseAbort });
    openWorkflow();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));

    fireEvent.click(await screen.findByRole("button", { name: "变基" }));
    expect(await screen.findByText("conflict.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续变基" }));
    await waitFor(() => expect(rebaseContinue).toHaveBeenCalledWith(
      "session-a", expect.any(String),
    ));
  });

  it("offers native merge abort and rebase abort for conflict results", async () => {
    const mergeConflict = {
      head: status.head,
      branch: status.branch,
      status: { ...status, conflictCount: 1, conflictFiles: ["merge.txt"] },
      operationState: "merge" as const,
      conflictFiles: ["merge.txt"],
    };
    const merge = vi.fn().mockResolvedValue(mergeConflict);
    const mergeAbort = vi.fn().mockResolvedValue({ ...mergeConflict, operationState: "none" });
    const { result } = renderControls({ merge, mergeAbort });
    openWorkflow();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));

    fireEvent.click(await screen.findByRole("button", { name: "合并" }));
    fireEvent.click(await screen.findByRole("button", { name: "中止合并" }));
    await waitFor(() => expect(mergeAbort).toHaveBeenCalledWith(
      "session-a", expect.any(String),
    ));

    result.unmount();
    const rebaseConflict = { ...mergeConflict, operationState: "rebase" as const };
    const rebase = vi.fn().mockResolvedValue(rebaseConflict);
    const rebaseAbort = vi.fn().mockResolvedValue({ ...rebaseConflict, operationState: "none" });
    renderControls({ rebase, rebaseAbort });
    openWorkflow();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(await screen.findByRole("button", { name: "变基" }));
    fireEvent.click(await screen.findByRole("button", { name: "中止变基" }));
    await waitFor(() => expect(rebaseAbort).toHaveBeenCalledWith(
      "session-a", expect.any(String),
    ));
  });

  it("offers branch creation for detached managed worktrees", async () => {
    const onCreateBranch = vi.fn();
    renderControls({ status: { ...status, branch: null }, onCreateBranch });

    fireEvent.click(await screen.findByRole("button", { name: "在此创建分支" }));
    expect(onCreateBranch).toHaveBeenCalledTimes(1);
    openWorkflow();
    expect(screen.getByRole("button", { name: "提交" })).toBeDisabled();
  });

  it("offers branch creation for a clean Local session", async () => {
    const onCreateBranch = vi.fn();
    renderControls({
      status: { ...status, worktreeId: null, branch: "main", dirty: false },
      onCreateBranch,
    });

    const createBranch = await screen.findByRole("button", { name: "创建分支" });
    expect(createBranch).toHaveClass("btn--secondary");
    fireEvent.click(createBranch);
    expect(onCreateBranch).toHaveBeenCalledTimes(1);
  });

  it("disables conflicting actions while an Agent Run is active", async () => {
    renderControls({ disabled: true });
    openWorkflow();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));

    expect(await screen.findByRole("button", { name: "获取" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "拉取" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "推送" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "合并" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "变基" })).toBeDisabled();
  });

  it("renders compact pill button with glyph and switches branch via dropdown", async () => {
    const switchBranch = vi.fn().mockResolvedValue({
      head: status.head,
      branch: "main",
      status: { ...status, worktreeId: null, branch: "main" },
    });
    renderControls({
      compact: true,
      expanded: false,
      status: { ...status, worktreeId: null, branch: "feature/review", dirty: false },
      switchBranch,
    });

    const pillAction = screen.getByRole("button", { name: "提交或推送" });
    expect(pillAction).toBeInTheDocument();
    expect(pillAction.querySelector(".git-workflow-commit-glyph")).toBeInTheDocument();
    expect(pillAction.querySelector(".git-workflow-pill-label")).not.toBeInTheDocument();

    const branchTrigger = await screen.findByRole("button", { name: "切换分支" });
    fireEvent.click(branchTrigger);
    const targetBranchItem = await screen.findByRole("menuitem", { name: "main" });
    expect(targetBranchItem).toBeInTheDocument();
    fireEvent.click(targetBranchItem);
    expect(switchBranch).toHaveBeenCalledWith("session-a", "main", expect.any(String));
  });

  it("displays label in compact pill button when workspace dock is expanded", () => {
    renderControls({ compact: true, expanded: true });

    const pillAction = screen.getByRole("button", { name: "提交或推送" });
    expect(pillAction.querySelector(".git-workflow-pill-label")).toHaveTextContent("提交或推送");
  });
});
