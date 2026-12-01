import { createRef } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentSummary } from "../../../shared/collaboration.generated.js";
import type { PlanDocument } from "../../../shared/planning.generated.js";
import { ArtifactProvider } from "./ArtifactContext.js";
import { EnvironmentPopover, type EnvironmentPopoverProps } from "./EnvironmentPopover.js";
import type { TurnArtifact } from "./TurnResults.js";

afterEach(() => cleanup());

function makePlan(overrides: Partial<PlanDocument> = {}): PlanDocument {
  return {
    id: "plan-1",
    sessionId: "session-1",
    runId: "run-1",
    revision: 1,
    title: "重构环境信息浮层",
    markdown: "# Plan",
    sha256: "a".repeat(64),
    status: "review",
    path: "/tmp/plan.md",
    updatedAt: 100,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: "agent-1",
    taskName: "keep-awake-review",
    role: "verifier",
    baseRole: "verifier",
    parentRunId: "run-1",
    sessionId: "child-session-1",
    runId: "child-run-1",
    status: "succeeded",
    task: "Verify keep awake",
    createdAt: 100,
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<TurnArtifact> = {}): TurnArtifact {
  return {
    path: "docs/report.md",
    kind: "file",
    runId: "run-1",
    itemId: "item-1",
    executionRoot: "/workspace",
    version: "a".repeat(64),
    sizeBytes: 120,
    title: "验证报告",
    ...overrides,
  };
}

function renderPopover(overrides: Partial<EnvironmentPopoverProps> = {}) {
  const props: EnvironmentPopoverProps = {
    popoverRef: createRef<HTMLDetailsElement>(),
    open: true,
    onToggle: vi.fn(),
    pendingAgentApprovals: 0,
    outputArtifacts: [],
    outputLoading: false,
    plans: [],
    onOpenPlan: vi.fn(),
    agents: [],
    agentApprovalCounts: {},
    onOpenAgent: vi.fn(),
    hasGit: false,
    isLocal: true,
    branch: "main",
    head: "1234567890abcdef",
    compareRef: "HEAD",
    additions: 0,
    deletions: 0,
    conflictCount: 0,
    handoffDisabled: false,
    handoffBusy: false,
    onHandoff: vi.fn(),
    onOpenReview: vi.fn(),
    onOpenGitWorkflow: vi.fn(),
    ...overrides,
  };

  const view = render(
    <ArtifactProvider
      value={{
        sessionId: "session-1",
        executionRoot: "/workspace",
        openFile: vi.fn(),
        openBrowser: vi.fn(),
        openExternal: vi.fn(),
        showInFinder: vi.fn(),
      }}
    >
      <EnvironmentPopover {...props} />
    </ArtifactProvider>,
  );

  return { ...view, props };
}

describe("EnvironmentPopover", () => {
  it("hides output section when empty and shows calm empty fallback when non-Git has no items", () => {
    renderPopover();
    const panel = screen.getByRole("region", { name: "环境信息预览" });

    expect(within(panel).queryByRole("region", { name: "输出内容" })).not.toBeInTheDocument();
    expect(within(panel).queryByText(/当前会话还没有已声明的输出产物/)).not.toBeInTheDocument();
    expect(within(panel).getByText("当前会话暂无环境项")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "提交或推送" })).not.toBeInTheDocument();
  });

  it("hides output section for Git session with zero outputs while keeping Git card and unified footer", () => {
    const onOpenReview = vi.fn();
    const onOpenGitWorkflow = vi.fn();
    const onHandoff = vi.fn();

    renderPopover({
      hasGit: true,
      isLocal: false,
      branch: "feat/env-popover",
      compareRef: "main",
      additions: 12,
      deletions: 3,
      conflictCount: 2,
      handoffDisabled: true,
      onOpenReview,
      onOpenGitWorkflow,
      onHandoff,
    });

    const panel = screen.getByRole("region", { name: "环境信息预览" });
    expect(within(panel).queryByRole("region", { name: "输出内容" })).not.toBeInTheDocument();
    expect(within(panel).queryByText("当前会话暂无环境项")).not.toBeInTheDocument();
    expect(within(panel).queryByText("›")).not.toBeInTheDocument();

    expect(within(panel).getByText("本地工作树")).toBeInTheDocument();
    expect(within(panel).getByText("feat/env-popover")).toBeInTheDocument();
    expect(within(panel).getByText("main")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "更改工作环境" })).toBeDisabled();

    expect(within(panel).getByText("2 冲突")).toBeInTheDocument();
    const changesBtn = within(panel).getByRole("button", { name: /变更/ });
    expect(changesBtn.querySelector(".git-line-summary")).not.toHaveClass("git-line-summary--clean");
    fireEvent.click(changesBtn);
    expect(onOpenReview).toHaveBeenCalledTimes(1);

    const commitBtn = within(panel).getByRole("button", { name: "提交或推送" });
    expect(commitBtn).toHaveClass("environment-popover__footer-btn");
    expect(commitBtn).not.toHaveAttribute("aria-busy");
    fireEvent.click(commitBtn);
    expect(onOpenGitWorkflow).toHaveBeenCalledTimes(1);
  });

  it("shows a running commit job on the Git entry and still opens the dialog", () => {
    const onOpenGitWorkflow = vi.fn();
    renderPopover({ hasGit: true, gitWorkflowBusy: true, onOpenGitWorkflow });

    const panel = screen.getByRole("region", { name: "环境信息预览" });
    const commitBtn = within(panel).getByRole("button", { name: "提交或推送" });
    expect(commitBtn).toHaveAttribute("aria-busy", "true");
    expect(commitBtn.querySelector(".btn-spinner")).toBeInTheDocument();
    fireEvent.click(commitBtn);
    expect(onOpenGitWorkflow).toHaveBeenCalledTimes(1);
  });

  it("shows detached HEAD badge and clean diff styling when additions and deletions are zero", () => {
    renderPopover({
      hasGit: true,
      isLocal: true,
      branch: null,
      head: "8bcaf22deadbeef",
      compareRef: "HEAD",
      additions: 0,
      deletions: 0,
      conflictCount: 0,
    });

    const panel = screen.getByRole("region", { name: "环境信息预览" });
    expect(within(panel).getByText("本地")).toBeInTheDocument();
    expect(within(panel).getByText("分离状态 @ 8bcaf22")).toHaveClass("environment-popover__branch-detached");
    const summary = within(panel).getByLabelText("修改行数");
    expect(summary).toHaveClass("git-line-summary--clean");
    expect(summary).toHaveTextContent("+0-0");
  });

  it("renders Plan count pill only for multiple plans and routes click to onOpenPlan", () => {
    const onOpenPlan = vi.fn();
    const { rerender } = renderPopover({
      plans: [makePlan()],
      onOpenPlan,
    });

    const panel = screen.getByRole("region", { name: "环境信息预览" });
    const planSection = within(panel).getByRole("region", { name: "计划" });
    expect(planSection.querySelector(".environment-popover__count")).toBeNull();
    fireEvent.click(within(planSection).getByRole("button", { name: "重构环境信息浮层" }));
    expect(onOpenPlan).toHaveBeenCalledTimes(1);

    rerender(
      <ArtifactProvider
        value={{
          sessionId: "session-1",
          executionRoot: "/workspace",
          openFile: vi.fn(),
          openBrowser: vi.fn(),
        }}
      >
        <EnvironmentPopover
          popoverRef={createRef<HTMLDetailsElement>()}
          open
          onToggle={vi.fn()}
          pendingAgentApprovals={0}
          outputArtifacts={[]}
          outputLoading={false}
          plans={[makePlan(), makePlan({ id: "plan-2", revision: 2, title: "旧版" })]}
          onOpenPlan={onOpenPlan}
          agents={[]}
          agentApprovalCounts={{}}
          onOpenAgent={vi.fn()}
          hasGit={false}
          isLocal
          branch={null}
          compareRef="HEAD"
          additions={0}
          deletions={0}
          conflictCount={0}
          handoffDisabled={false}
          handoffBusy={false}
          onHandoff={vi.fn()}
          onOpenReview={vi.fn()}
          onOpenGitWorkflow={vi.fn()}
        />
      </ArtifactProvider>,
    );

    expect(screen.getByRole("region", { name: "计划" }).querySelector(".environment-popover__count")).toHaveTextContent("2");
  });

  it("renders header approval badge, verifier role pill, agent error alert, and agent click", () => {
    const onOpenAgent = vi.fn();
    const verifier = makeAgent();
    const worker = makeAgent({
      id: "agent-2",
      taskName: "fix-tests",
      role: "worker",
      baseRole: "worker",
      sessionId: "child-session-2",
      status: "waiting_approval",
    });

    renderPopover({
      pendingAgentApprovals: 2,
      agents: [verifier, worker],
      agentsError: "同步延迟",
      agentApprovalCounts: { "child-session-2": 2 },
      onOpenAgent,
      outputArtifacts: [makeArtifact()],
    });

    const panel = screen.getByRole("region", { name: "环境信息预览" });
    expect(panel.querySelector(".environment-popover__header-badge")).toHaveTextContent("2 待审批");

    const agentSection = within(panel).getByRole("region", { name: "智能体" });
    expect(within(agentSection).getByRole("alert")).toHaveTextContent("同步延迟");
    expect(within(agentSection).getByText("待审批 2")).toBeInTheDocument();
    expect(within(agentSection).getByText("verifier")).toHaveClass("agent-role-pill--verifier");

    fireEvent.click(within(agentSection).getByRole("button", { name: /keep-awake-review/ }));
    expect(onOpenAgent).toHaveBeenCalledWith(verifier);
    expect(within(panel).queryByText("›")).not.toBeInTheDocument();
  });
});
