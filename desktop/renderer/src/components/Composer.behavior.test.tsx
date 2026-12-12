import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { Composer, type ComposerProps } from "./Composer.js";
import { setInlineEditorSelectionOffsets } from "./InlineRichEditor.js";
import { InputContextProvider, InputDropZone } from "./InputContext.js";
import {
  EIDOS_SESSION_DRAG_MIME,
  clearActiveSessionDrag,
  serializeSessionDragPayload,
  setActiveSessionDrag,
} from "../session-drag.js";
import { useInputDrafts } from "../app/useInputDrafts.js";
import { QUERY_CLIPBOARD_MIME, buildQueryClipboardPayload, serializeQueryClipboardPayload } from "../../../shared/query-clipboard.js";
import { clearQueryClipboardMirror, writeQueryToClipboard } from "../query-clipboard.js";
import {
  canonicalizeInlineText,
  insertInlineReferenceAtSelection,
  isInlineReference,
  removeInlineReferenceTokenById,
} from "../../../shared/inline-references.js";
import type { ModelListResult, Run } from "../contracts.js";
import type { InputReference } from "../../../shared/input-context.js";

const mockModelList: ModelListResult = {
  defaultModelId: "deepseek-v4-flash",
  models: [
    {
      id: "deepseek-v4-flash", name: "DeepSeek-V4 Flash", vendor: "DeepSeek",
      provider: "deepseek", url: "https://api.deepseek.com/chat/completions",
      supportsToolCall: true, supportsImages: false, supportsReasoning: true,
      reasoning: { defaultSelection: "high", selections: ["high", "max"] },
    },
  ],
};

async function findBranchCard(title: string): Promise<HTMLElement> {
  const heading = await screen.findByText(title, { selector: ".composer-git-card__title" });
  return heading.closest<HTMLElement>("[role='tooltip']")!;
}

const defaultProps: ComposerProps = {
  composerMode: "idle",
  activeRun: undefined,
  input: "",
  modelList: mockModelList,
  selectedModelId: "deepseek-v4-flash",
  contextUsage: undefined,
  modelConfigured: true,
  modelLoading: false,
  isSubmitting: false,
  submitKind: undefined,
  cancelingRunId: undefined,
  onInputChange: vi.fn(),
  onSubmit: vi.fn(),
  onCancel: vi.fn(),
  onModelChange: vi.fn(),
  onOpenModelSettings: vi.fn(),
};

const composerReference: InputReference = {
  id: "a".repeat(64),
  kind: "file",
  label: "notes.txt",
  source: "/workspace/notes.txt",
  sha256: "b".repeat(64),
  status: "content",
  size: 12,
};

describe("Composer DOM interaction & state behavior", () => {
  it("chooses an SSH target only in the projectless draft and shows the bound connection", () => {
    const target = {
      id: "7a76f089-5b2e-444d-880c-4198ec37a694",
      name: "Build Box", host: "build.example.test", username: "dev", port: 22, directory: "/home/dev/project",
    };
    const onChange = vi.fn();
    const onSettings = vi.fn();
    const draftRemote = { connections: [target], selected: undefined, onChange, onSettings };
    const { rerender } = render(
      <Composer {...defaultProps} projectless draftRemote={draftRemote} onSelectProject={vi.fn()} />,
    );
    const select = screen.getByLabelText("会话执行位置");
    expect(select).toHaveValue("local");
    fireEvent.change(select, { target: { value: "settings" } });
    expect(onSettings).toHaveBeenCalledOnce();
    fireEvent.change(select, { target: { value: target.id } });
    expect(onChange).toHaveBeenCalledWith(target.id);
    rerender(<Composer {...defaultProps} projectless draftRemote={{ ...draftRemote, selected: target }} onSelectProject={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "选择项目" })).toBeNull();
    rerender(<Composer {...defaultProps} projectless showSessionContext={false} remoteConnection={target} />);
    expect(screen.getByText("SSH · Build Box")).toBeVisible();
    expect(screen.queryByLabelText("会话执行位置")).toBeNull();
  });

  it("creates and references an agent without sending or discarding the existing draft", async () => {
    const saved = { source: "/data/agents/new-agent.toml", version: "b".repeat(64), text: "", definition: { schemaVersion: 1, name: "new-agent", description: "负责调查", instructions: "报告源码证据。" } };
    const add = vi.fn(); const settings = vi.fn(); const submit = vi.fn();
    const agentReference = { ...composerReference, kind: "agent", label: "new-agent", source: "new-agent" };
    const api = {
      listSkills: vi.fn().mockResolvedValue({ skills: [] }), listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
      listMcpServers: vi.fn().mockResolvedValue({ servers: [] }), listSessions: vi.fn().mockResolvedValue({ items: [] }),
      listAgentTypes: vi.fn().mockResolvedValue({ agents: [] }), listModels: vi.fn().mockResolvedValue(mockModelList),
      listWorkspaceDirectory: vi.fn().mockResolvedValue({ entries: [], truncated: false }), onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      saveAgentDefinition: vi.fn().mockResolvedValue(saved), prepareInput: vi.fn().mockResolvedValue(agentReference),
    };
    Object.defineProperty(window, "eidosRuntime", { configurable: true, writable: true, value: api });
    render(<InputContextProvider sessionId="session-1" workspaceRoot="/workspace" ready onAdd={add} onSettings={settings}>
      <Composer {...defaultProps} input="保留已有草稿" onSubmit={submit} />
    </InputContextProvider>);
    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
    fireEvent.click(await screen.findByRole("tab", { name: "智能体" }));
    fireEvent.click(screen.getByRole("button", { name: "+ 创建智能体" }));
    expect(await screen.findByRole("dialog", { name: "创建智能体" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "new-agent" } });
    fireEvent.change(screen.getByLabelText("用途说明"), { target: { value: "负责调查" } });
    fireEvent.change(screen.getByLabelText(/Agent\.md|指令/), { target: { value: "报告源码证据。" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并引用" }));
    await waitFor(() => expect(add).toHaveBeenCalledWith("session-1", agentReference));
    expect(api.prepareInput).toHaveBeenCalledWith({ kind: "agent", source: "new-agent", sessionId: "session-1" });
    expect(screen.getByRole("textbox")).toHaveValue("保留已有草稿");
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
    fireEvent.click(await screen.findByRole("tab", { name: "智能体" }));
    fireEvent.click(screen.getByRole("button", { name: "管理智能体" }));
    expect(settings).toHaveBeenCalledWith("agents");
  });
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("modelLoading retains draft editing and disables execution", () => {
    render(<Composer {...defaultProps} modelLoading={true} input="Some text" />);

    const textarea = screen.getByPlaceholderText("正在加载模型配置…");
    const submitBtn = screen.getByRole("button", { name: "加载中…" });

    expect(textarea).toBeEnabled();
    expect(submitBtn).toBeDisabled();
  });

  it("Missing selectedModelId (undefined) disables submit button", () => {
    render(<Composer {...defaultProps} selectedModelId={undefined} input="Valid task text" />);

    const submitBtn = screen.getByRole("button", { name: "开始" });
    expect(submitBtn).toBeDisabled();
  });

  it("keeps the configured model selector available between completed Turns", () => {
    const onModelChange = vi.fn();
    const modelList: ModelListResult = {
      ...mockModelList,
      models: [
        ...mockModelList.models,
        {
          id: "glm-5.3-flash", name: "GLM 5.3 Flash", vendor: "Volcengine",
          provider: "volcengine", url: "https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions",
          supportsToolCall: true, supportsImages: false, supportsReasoning: true,
          reasoning: { defaultSelection: "max", selections: ["low", "high", "max"] },
        },
      ],
    };
    render(<Composer {...defaultProps} modelList={modelList} onModelChange={onModelChange} />);

    fireEvent.click(screen.getByRole("button", { name: /打开模型和思考强度菜单/ }));
    fireEvent.click(screen.getByRole("radio", { name: /GLM 5\.3 Flash/ }));

    expect(onModelChange).toHaveBeenCalledWith("glm-5.3-flash");
  });

  it("keeps model selection available when the selected model has no configurable reasoning choices", () => {
    const modelList: ModelListResult = {
      ...mockModelList,
      models: mockModelList.models.map((model) => ({ ...model, reasoning: null })),
    };
    render(<Composer {...defaultProps} modelList={modelList} />);

    fireEvent.click(screen.getByRole("button", { name: /DeepSeek-V4 Flash.*选择模型/ }));

    expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: /思考强度/ })).not.toBeInTheDocument();
  });

  it("shows provider, estimated, and empty context usage states beside the model", () => {
    const { rerender } = render(
      <Composer
        {...defaultProps}
        contextUsage={{
          activeTokens: 185_000,
          windowTokens: 258_000,
          percentUsed: 71.7,
          source: "provider",
        }}
      />,
    );
    expect(screen.getByText("上下文 71.7% · 185K / 258K")).toBeInTheDocument();

    rerender(<Composer {...defaultProps} contextUsage={{
      activeTokens: 185_000,
      windowTokens: 803_000,
      percentUsed: 23,
      source: "estimated",
    }} />);
    expect(screen.getByText("上下文 ≈23% · ≈185K / 803K")).toBeInTheDocument();

    rerender(<Composer {...defaultProps} contextUsage={undefined} />);
    expect(screen.getByText("上下文 --")).toBeInTheDocument();
  });

  it("hides the context indicator without a Run and shows it when a Run exists", () => {
    const { rerender } = render(<Composer {...defaultProps} showContextIndicator={false} />);

    expect(screen.queryByRole("region", { name: "上下文 --" })).not.toBeInTheDocument();

    rerender(<Composer {...defaultProps} showContextIndicator />);
    expect(screen.getByRole("region", { name: "上下文 --" })).toBeInTheDocument();
  });

  it("renders project context above the input and defaults execution mode to Local", () => {
    const onExecutionModeChange = vi.fn();
    const onBranchChange = vi.fn();
    const onLeaveProject = vi.fn();
    render(
      <Composer
        {...defaultProps}
        project={{ id: "project-a", workspaceRoot: "/workspace/star-hub", gitAvailable: true }}
        executionMode={undefined}
        branch="dev-830-xl"
        branches={["main", "dev-830-xl"]}
        onBranchChange={onBranchChange}
        onExecutionModeChange={onExecutionModeChange}
        onLeaveProject={onLeaveProject}
      />,
    );

    expect(screen.getByText("star-hub")).toBeInTheDocument();
    expect(screen.getByLabelText("本地分支")).toHaveValue("dev-830-xl");
    expect(screen.getByLabelText("执行方式")).toHaveValue("local");
    const leaveProjectButton = screen.getByRole("button", { name: "不在项目中工作" });
    expect(leaveProjectButton).toHaveClass("composer-context-project-action");
    expect(leaveProjectButton.querySelector(".composer-context-project-close")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("执行方式"), { target: { value: "worktree" } });
    expect(onExecutionModeChange).toHaveBeenCalledWith("worktree");
    fireEvent.change(screen.getByLabelText("本地分支"), { target: { value: "main" } });
    expect(onBranchChange).toHaveBeenCalledWith("main");
    fireEvent.click(leaveProjectButton);
    expect(onLeaveProject).toHaveBeenCalledTimes(1);
  });

  it("hides execution mode and branch for a non-Git project", () => {
    render(
      <Composer
        {...defaultProps}
        project={{ id: "project-a", workspaceRoot: "/workspace/plain", gitAvailable: false }}
        executionMode="local"
        branch="main"
        onExecutionModeChange={vi.fn()}
        onLeaveProject={vi.fn()}
      />,
    );

    expect(screen.getByText("plain")).toBeInTheDocument();
    expect(screen.queryByLabelText("执行方式")).not.toBeInTheDocument();
    expect(screen.queryByText("main")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "不在项目中工作" })).toBeInTheDocument();
  });

  it("shows the current local branch while allowing a dirty checkout to start", async () => {
    const onRefresh = vi.fn();
    const onSubmit = vi.fn();
    render(<Composer {...defaultProps} input="保留草稿" onSubmit={onSubmit}
      project={{ id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true }} executionMode="local"
      draftGit={{
        context: { gitAvailable: true, currentBranch: "topic", head: "commit", branches: ["main", "topic"], dirty: true, changedFileCount: 1 },
        error: undefined, selectedBase: undefined, canCopy: false, copyChanges: false,
        onSelectBranch: vi.fn(), onCopyChanges: vi.fn(), onRefresh,
      }} />);
    const branch = screen.getByLabelText("当前分支");
    expect(branch).toHaveValue("topic");
    expect(branch).toBeDisabled();
    expect(branch).toHaveAccessibleDescription("有未提交改动 · 本地切换不可用。请先提交改动或使用 Git stash，再切换本地分支。");
    // The status lives in a hover card on the branch, not inline in the composer.
    expect(screen.queryByRole("button", { name: "刷新 Git 状态" })).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.mouseEnter(branch.closest("label")!);
    const card = await findBranchCard("有未提交改动 · 本地切换不可用");
    expect(card).toHaveTextContent("请先提交改动或使用 Git stash，再切换本地分支。");
    fireEvent.click(within(card).getByRole("button", { name: "刷新 Git 状态" }));
    expect(onRefresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "开始" }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("keeps a blocked branch reachable by keyboard and refreshes Git when it is focused", () => {
    const onRefresh = vi.fn();
    render(<Composer {...defaultProps}
      project={{ id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true }} executionMode="local"
      draftGit={{
        context: { gitAvailable: true, currentBranch: "topic", head: "commit", branches: ["main", "topic"], dirty: true, changedFileCount: 1 },
        error: undefined, selectedBase: undefined, canCopy: false, copyChanges: false,
        onSelectBranch: vi.fn(), onCopyChanges: vi.fn(), onRefresh,
      }} />);
    const trigger = screen.getByLabelText("当前分支").closest("label")!;
    expect(trigger).toHaveAttribute("tabindex", "0");
    fireEvent.focus(trigger);
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("shows a muted branch trigger with a retry card when Git cannot be read", async () => {
    const onRefresh = vi.fn();
    render(<Composer {...defaultProps}
      project={{ id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true }} executionMode="local"
      draftGit={{
        context: undefined, error: "Git 不可用", selectedBase: undefined, canCopy: false, copyChanges: false,
        onSelectBranch: vi.fn(), onCopyChanges: vi.fn(), onRefresh,
      }} />);
    const trigger = screen.getByText("Git 状态不可用").closest("span[tabindex]")!;
    fireEvent.mouseEnter(trigger);
    const card = await findBranchCard("无法读取 Git 状态");
    expect(card).toHaveTextContent("Git 不可用");
    fireEvent.click(within(card).getByRole("button", { name: "重新读取 Git 状态" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("shows the matching icon for local and worktree execution", () => {
    const props = { ...defaultProps, project: { id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true } };
    const { rerender } = render(<Composer {...props} executionMode="local" onExecutionModeChange={vi.fn()} />);
    const mode = screen.getByLabelText("执行方式").closest("label")!;
    expect(mode.querySelector("svg")?.innerHTML).toContain("M1.75 16h16.5");
    rerender(<Composer {...props} executionMode="worktree" onExecutionModeChange={vi.fn()} />);
    expect(mode.querySelector("svg")?.innerHTML).toContain("M6 9.25V12");
  });

  it("keeps the source branch unchanged when choosing a worktree base and copy option", () => {
    const onSelectBranch = vi.fn();
    const onCopyChanges = vi.fn();
    render(<Composer {...defaultProps}
      project={{ id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true }} executionMode="worktree"
      draftGit={{
        context: { gitAvailable: true, currentBranch: "topic", head: "commit", branches: ["main", "topic"], dirty: true,
          changedFileCount: 1, occupiedBranches: ["main"] },
        error: undefined, selectedBase: undefined, canCopy: true, copyChanges: false,
        onSelectBranch, onCopyChanges, onRefresh: vi.fn(),
      }} />);
    const base = screen.getByLabelText("起点分支");
    // The current branch is the first, default option and is not listed a second time.
    expect(base).toHaveDisplayValue("topic");
    expect(within(base).getAllByRole("option").map((option) => option.textContent)).toEqual(["topic", "main"]);
    expect(screen.queryByText("起点分支", { selector: ":not(.sr-only)" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "main" })).toBeEnabled();
    fireEvent.change(base, { target: { value: "main" } });
    expect(onSelectBranch).toHaveBeenCalledWith("main");
    // Copying uncommitted changes lives in the "⋯" menu, not inline in the row.
    expect(screen.queryByRole("checkbox", { name: "复制当前未提交改动" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "更多工作树选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制当前未提交改动" }));
    expect(onCopyChanges).toHaveBeenCalledWith(true);
  });

  it("shows an explicitly chosen current branch as the default worktree base and marks enabled copying", () => {
    render(<Composer {...defaultProps}
      project={{ id: "project-a", workspaceRoot: "/workspace/repo", gitAvailable: true }} executionMode="worktree"
      draftGit={{
        context: { gitAvailable: true, currentBranch: "topic", head: "commit", branches: ["main", "topic"], dirty: true, changedFileCount: 1 },
        error: undefined, selectedBase: "topic", canCopy: true, copyChanges: true,
        onSelectBranch: vi.fn(), onCopyChanges: vi.fn(), onRefresh: vi.fn(),
      }} />);
    expect(screen.getByLabelText("起点分支")).toHaveDisplayValue("topic");
    const more = screen.getByRole("button", { name: "更多工作树选项：将复制当前未提交改动" });
    expect(more).toHaveClass("is-active");
  });

  it("offers project selection for a new projectless conversation", () => {
    const onSelectProject = vi.fn();
    render(
      <Composer
        {...defaultProps}
        project={null}
        onSelectProject={onSelectProject}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
    expect(onSelectProject).toHaveBeenCalledTimes(1);
  });

  it("empty local model configuration disables submit and guides to settings", () => {
    const onOpenModelSettings = vi.fn();
    render(
      <Composer
        {...defaultProps}
        modelConfigured={false}
        input="Valid task text"
        onOpenModelSettings={onOpenModelSettings}
      />,
    );

    const submitBtn = screen.getByRole("button", { name: "开始" });
    expect(submitBtn).toBeDisabled();
    expect(screen.getByPlaceholderText("请先在设置中添加模型")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "前往模型设置" }));
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });

  it("read-only execution retains draft editing and disables submission", () => {
    render(<Composer {...defaultProps} composerMode="read_only" input="Valid task text" />);

    const textarea = screen.getByPlaceholderText("暂无法执行，可继续编辑草稿");
    const submitBtn = screen.getByRole("button", { name: "开始" });

    expect(textarea).toBeEnabled();
    expect(submitBtn).toBeDisabled();
  });

  it.each(["running", "waiting_approval", "finalizing"] as const)("%s uses one action button for queueing or stopping", (status) => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const activeRun: Run = { id: "active", sessionId: "s", modelId: "deepseek-v4-flash", status,
      modelStepCount: 1, createdAt: 1, updatedAt: 1, allowedActions: ["cancel"] };
    const { rerender } = render(<Composer {...defaultProps} composerMode={status} activeRun={activeRun}
      input="Next task" onSubmit={onSubmit} onCancel={onCancel} />);
    expect(screen.getByRole("textbox")).toBeEnabled();
    const submit = screen.getByRole("button", { name: "排队" });
    expect(submit).toBeEnabled();
    expect(screen.queryByRole("button", { name: "取消 Run" })).not.toBeInTheDocument();
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    if (status === "running") {
      rerender(<Composer {...defaultProps} composerMode={status} activeRun={activeRun}
        input="" onSubmit={onSubmit} onCancel={onCancel} />);
      expect(screen.getByRole("button", { name: "取消 Run" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "排队" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "取消 Run" }));
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "开始" })).not.toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: /打开模型和思考强度菜单/ })).toBeEnabled();
  });

  it("shows the approval mode selector and reports the next Run mode", () => {
    const onApprovalModeChange = vi.fn();
    const { rerender } = render(
      <Composer
        {...defaultProps}
        approvalMode="manual"
        onApprovalModeChange={onApprovalModeChange}
      />,
    );

    const selector = screen.getByRole("button", { name: "审批模式：请求审批" });
    expect(selector).toHaveTextContent("请求审批");
    expect(selector.querySelector("svg")).toBeNull();
    expect(
      screen.getByRole("button", { name: /打开模型和思考强度菜单/ }).querySelector(".model-selector__trigger-chevron"),
    ).toBeNull();

    fireEvent.click(selector);
    const autoReview = screen.getByRole("radio", { name: /替我审批.*推荐/ });
    expect(autoReview).toBeInTheDocument();
    fireEvent.click(autoReview);
    expect(onApprovalModeChange).toHaveBeenCalledWith("auto_review");

    rerender(
      <Composer
        {...defaultProps}
        approvalMode="full_access"
        onApprovalModeChange={onApprovalModeChange}
      />,
    );
    expect(screen.getByRole("button", { name: "审批模式：完全访问" })).toBeInTheDocument();

    rerender(
      <Composer
        {...defaultProps}
        composerMode="waiting_approval"
        approvalMode="auto_review"
        onApprovalModeChange={onApprovalModeChange}
      />,
    );
    expect(screen.getByRole("button", { name: "审批模式：替我审批" })).toBeEnabled();
  });

  it("starting mode presents starting loading state", () => {
    render(
      <Composer
        {...defaultProps}
        composerMode="starting"
        input="New task"
        submitKind="start"
      />,
    );

    const submitBtn = screen.getByRole("button", { name: "启动中…" });
    expect(submitBtn).toBeDisabled();
  });

  it("running mode presents Cancel button when allowed and hides when not allowed", () => {
    const activeRunAllowed: Run = {
      id: "run-1",
      sessionId: "session-1",
      status: "running",
      modelId: "deepseek-v4-flash",
      modelStepCount: 1,
      createdAt: 1000,
      startedAt: 1000,
      updatedAt: 1000,
      allowedActions: ["cancel"],
    };

    const { rerender } = render(
      <Composer
        {...defaultProps}
        composerMode="running"
        activeRun={activeRunAllowed}
        input=""
      />,
    );

    expect(screen.getByRole("button", { name: "取消 Run" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /打开模型和思考强度菜单/ })).toBeEnabled();

    const activeRunDisallowed: Run = {
      ...activeRunAllowed,
      allowedActions: [],
    };

    rerender(
      <Composer
        {...defaultProps}
        composerMode="running"
        activeRun={activeRunDisallowed}
        input=""
      />,
    );

    expect(screen.queryByRole("button", { name: "取消 Run" })).not.toBeInTheDocument();
  });

  it("Empty input cannot submit", () => {
    render(<Composer {...defaultProps} input="   " />);

    const submitBtn = screen.getByRole("button", { name: "开始" });
    expect(submitBtn).toBeDisabled();
  });

  it("opens the input picker from the add button when a draft context is ready", async () => {
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        listSkills: vi.fn().mockResolvedValue({ skills: [] }),
        listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
        listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
        listSessions: vi.fn().mockResolvedValue({ items: [] }),
        listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      },
    });
    render(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={vi.fn()}
        onSettings={vi.fn()}
      >
        <Composer {...defaultProps} />
      </InputContextProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));

    expect(await screen.findByRole("listbox", { name: "引用候选" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加文件" })).toBeInTheDocument();
  });

  it.each([
    ["/sk", "快捷指令"],
    ["$de", "选择 Skill"],
    ["@no", "选择引用"],
  ])("opens the matching inline picker for %s", async (value, title) => {
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        listSkills: vi.fn().mockResolvedValue({ skills: [] }),
        listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
        listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
        listSessions: vi.fn().mockResolvedValue({ items: [] }),
        listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      },
    });
    render(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={vi.fn()}
        onSettings={vi.fn()}
      >
        <Composer {...defaultProps} />
      </InputContextProvider>,
    );

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value, selectionStart: value.length },
    });

    expect(await screen.findByText(title)).toBeInTheDocument();
  });

  it("allows selecting a skill candidate directly from / shortcut and consumes the mention", async () => {
    const onAdd = vi.fn();
    const onInputChange = vi.fn();
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        listSkills: vi.fn().mockResolvedValue({
          skills: [{
            qualifiedId: "system:plugin-creator",
            name: "plugin-creator",
            description: "Create plugins",
            sourceKind: "system",
            pluginId: "",
            available: true,
            enabled: true,
          }],
        }),
        listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
        listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
        listSessions: vi.fn().mockResolvedValue({ items: [] }),
        listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
        prepareInput: vi.fn().mockResolvedValue({
          id: "skill-1",
          kind: "skill",
          label: "plugin-creator",
          source: "system:plugin-creator",
          status: "content",
        }),
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      },
    });

    function Wrapper() {
      const [input, setInput] = useState("");
      return (
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready
          onAdd={onAdd}
          onSettings={vi.fn()}
        >
          <Composer
            {...defaultProps}
            input={input}
            onInputChange={(value) => {
              setInput(value);
              onInputChange(value);
            }}
          />
        </InputContextProvider>
      );
    }
    render(<Wrapper />);

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "/plug", selectionStart: 5 },
    });

    const skillOption = await screen.findByRole("option", { name: /plugin-creator/ });
    fireEvent.click(skillOption);

    await waitFor(() => {
      expect(onAdd).toHaveBeenCalledWith("session-1", expect.objectContaining({
        kind: "skill",
        source: "system:plugin-creator",
      }));
    });
    expect(onInputChange).toHaveBeenCalledWith("");
  });

  it("allows a reference-only draft to submit", () => {
    const onSubmit = vi.fn();
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: { onInputQuote: vi.fn().mockReturnValue(vi.fn()) },
    });
    render(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={vi.fn()}
        onSettings={vi.fn()}
      >
        <Composer {...defaultProps} references={[composerReference]} onSubmit={onSubmit} />
      </InputContextProvider>,
    );

    const submit = screen.getByRole("button", { name: "开始" });
    expect(submit).not.toBeDisabled();
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("IME composition (isComposing) ignores Enter key submission", () => {
    const onSubmitSpy = vi.fn();
    render(<Composer {...defaultProps} input="输入中" onSubmit={onSubmitSpy} />);

    const textarea = screen.getByRole("textbox");

    // Simulate Enter while IME composition is active (e.g. typing Chinese characters)
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(onSubmitSpy).not.toHaveBeenCalled();

    // Plain Enter submits
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    expect(onSubmitSpy).toHaveBeenCalledTimes(1);
  });

  it("Shift+Enter does not submit", () => {
    const onSubmitSpy = vi.fn();
    render(<Composer {...defaultProps} input="Line 1" onSubmit={onSubmitSpy} />);

    const textarea = screen.getByRole("textbox");
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(onSubmitSpy).not.toHaveBeenCalled();
  });

  it("automatically focuses textarea when input transitions from disabled to enabled after run completion", () => {
    let rafCallback: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallback = cb;
      return 123;
    });

    const { rerender } = render(
      <Composer {...defaultProps} draftReady={false} input="" />,
    );

    const textarea = screen.getByRole("textbox");
    expect(textarea).toBeDisabled();

    // Rerender when run finishes and composerMode returns to idle
    rerender(<Composer {...defaultProps} composerMode="idle" input="" />);

    expect(textarea).not.toBeDisabled();
    expect(rafCallback).toBeDefined();

    rafCallback!(100);
    expect(textarea).toHaveFocus();
  });

  it("unmount cancels pending focus animation frame", () => {
    let rafCallback: FrameRequestCallback | undefined;
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame");
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallback = cb;
      return 456;
    });

    const { rerender, unmount } = render(
      <Composer {...defaultProps} draftReady={false} input="" />,
    );

    rerender(<Composer {...defaultProps} composerMode="idle" input="" />);
    expect(rafCallback).toBeDefined();

    unmount();
    expect(cancelSpy).toHaveBeenCalledWith(456);
  });

  it("keeps the same focused textarea while editing and clearing a multiline draft", () => {
    const { rerender } = render(<Composer {...defaultProps} input={"Line 1\nLine 2\nLine 3"} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(3, 3);

    rerender(<Composer {...defaultProps} input={"Line\nLine 2\nLine 3"} />);
    expect(screen.getByRole("textbox")).toBe(textarea);
    expect(textarea).toHaveFocus();
    expect(textarea).toHaveValue("Line\nLine 2\nLine 3");

    rerender(<Composer {...defaultProps} input="" />);
    expect(screen.getByRole("textbox")).toBe(textarea);
    expect(textarea).toHaveFocus();
    expect(textarea).toHaveValue("");
  });

  it("splits shelf attachments above input and renders inline tokens inside rich editor with atomic Backspace deletion", () => {
    const onRemoveReference = vi.fn();
    const onInputChange = vi.fn();
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      },
    });
    const skillRef: InputReference = {
      ...composerReference,
      id: "skill-ref-1",
      kind: "skill",
      label: "frontend-design",
      source: "skills/frontend-design",
    };
    const historyRef: InputReference = {
      ...composerReference,
      id: "history-ref-2",
      kind: "history",
      label: "上次对话",
      source: "session-prev",
    };

    const inlineDraft = "先参考 [$frontend-design](ref:skill-ref-1) 再结合 [@上次对话](ref:history-ref-2) 请继续优化";
    const { container, rerender } = render(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={vi.fn()}
        onSettings={vi.fn()}
      >
        <Composer
          {...defaultProps}
          input={inlineDraft}
          references={[composerReference, skillRef, historyRef]}
          onInputChange={onInputChange}
          onRemoveReference={onRemoveReference}
        />
      </InputContextProvider>,
    );

    const shelfList = container.querySelector(".composer > .input-reference-list--shelf");
    const richEditor = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement | null;

    expect(shelfList).not.toBeNull();
    expect(shelfList?.textContent).toContain("notes.txt");
    expect(shelfList?.textContent).not.toContain("frontend-design");

    expect(richEditor).not.toBeNull();
    expect(richEditor?.textContent).toBe("先参考 frontend-design 再结合 上次对话 请继续优化");

    // Caret right after "history-ref-2" -> Backspace atomically removes that inline token
    const historyEndOffset = inlineDraft.indexOf("[@上次对话](ref:history-ref-2)") + "[@上次对话](ref:history-ref-2)".length;
    richEditor!.focus();
    setInlineEditorSelectionOffsets(richEditor!, historyEndOffset, historyEndOffset);
    fireEvent.keyDown(richEditor!, { key: "Backspace" });

    expect(onRemoveReference).toHaveBeenCalledWith("history-ref-2");
    expect(onInputChange).toHaveBeenCalledWith("先参考 [$frontend-design](ref:skill-ref-1) 再结合  请继续优化");

    // When only shelf references remain, native <textarea> renders and Backspace at 0 does not remove shelf cards
    onRemoveReference.mockClear();
    rerender(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={vi.fn()}
        onSettings={vi.fn()}
      >
        <Composer
          {...defaultProps}
          input=""
          references={[composerReference]}
          onRemoveReference={onRemoveReference}
        />
      </InputContextProvider>,
    );
    const updatedTextarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(updatedTextarea.tagName).toBe("TEXTAREA");
    updatedTextarea.setSelectionRange(0, 0);
    fireEvent.keyDown(updatedTextarea, { key: "Backspace" });
    expect(onRemoveReference).not.toHaveBeenCalled();
  });

  it("inserts inline references at the active cursor position mid-sentence and opens preview on click", async () => {
    const lunaAgentRef: InputReference = {
      ...composerReference,
      id: "111122223333" + "0".repeat(52),
      kind: "agent",
      label: "luna-work",
      source: "luna-work",
      status: "selection",
    };
    const docxSkillRef: InputReference = {
      ...composerReference,
      id: "aabbccddeeff" + "9".repeat(52),
      kind: "skill",
      label: "docx",
      source: "skills/docx",
      status: "content",
    };

    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: {
        listSkills: vi.fn().mockResolvedValue({
          skills: [{
            qualifiedId: "skills/docx",
            name: "docx",
            description: "输出 Word 文档",
            sourceKind: "user",
            available: true,
            enabled: true,
          }],
        }),
        listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
        listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
        listSessions: vi.fn().mockResolvedValue({ items: [] }),
        listAgentTypes: vi.fn().mockResolvedValue({
          agents: [{
            name: "luna-work",
            source: "/workspace/.eidos/agents/luna-work.toml",
            description: "美食调研子智能体",
            sourceKind: "user",
            available: true,
            enabled: true,
          }],
        }),
        listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
        prepareInput: vi.fn().mockImplementation(async (req: { kind: string }) =>
          req.kind === "agent" ? lunaAgentRef : docxSkillRef,
        ),
        readInput: vi.fn().mockResolvedValue({
          reference: docxSkillRef,
          text: "---\nname: docx\ndescription: 输出 Word 文档\n---\nGenerate structured docx files.",
        }),
        onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      },
    });

    let latestText = "";
    function StatefulHarness() {
      const [text, setText] = useState("用这个帮我对比。并且输出文档。");
      const [refs, setRefs] = useState<InputReference[]>([]);
      const textRef = { current: text };
      const refsRef = { current: refs };
      latestText = text;
      const updateText = (next: string) => {
        textRef.current = next;
        setText(next);
      };
      const updateRefs = (next: InputReference[]) => {
        refsRef.current = next;
        setRefs(next);
      };
      return (
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready
          onAdd={(_sid, ref) => updateRefs([...refsRef.current, ref])}
          onInsert={(_sid, ref, range) => {
            if (!isInlineReference(ref)) {
              updateRefs([...refsRef.current, ref]);
              return undefined;
            }
            const base = canonicalizeInlineText(textRef.current, refsRef.current);
            const inserted = insertInlineReferenceAtSelection(base, ref, range);
            updateText(inserted.text);
            updateRefs([...refsRef.current.filter((r) => r.id !== ref.id), ref]);
            return inserted.caretOffset;
          }}
          onSettings={vi.fn()}
        >
          <Composer
            {...defaultProps}
            input={text}
            references={refs}
            onInputChange={updateText}
            onRemoveReference={(id) => {
              updateText(removeInlineReferenceTokenById(textRef.current, id));
              updateRefs(refsRef.current.filter((r) => r.id !== id));
            }}
          />
        </InputContextProvider>
      );
    }

    const { container } = render(<StatefulHarness />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;

    // 1. Place cursor at index 0 (start of sentence) and insert luna-work via "+" picker
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    fireEvent.select(textarea);
    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
    fireEvent.click(await screen.findByRole("tab", { name: "智能体" }));
    fireEvent.click(await screen.findByRole("option", { name: /luna-work/ }));

    await waitFor(() => {
      expect(latestText).toBe("[@luna-work](ref:111122223333)用这个帮我对比。并且输出文档。");
    });

    // 2. Move cursor right after "对比。" inside InlineRichEditor and insert docx via "+" picker
    const richEditor = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement;
    expect(richEditor).not.toBeNull();
    const midSentenceOffset = "[@luna-work](ref:111122223333)用这个帮我对比。".length;
    richEditor.focus();
    setInlineEditorSelectionOffsets(richEditor, midSentenceOffset, midSentenceOffset);
    fireEvent.click(richEditor);

    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Skill" }));
    fireEvent.click(await screen.findByRole("option", { name: /docx/ }));

    await waitFor(() => {
      expect(latestText).toBe(
        "[@luna-work](ref:111122223333)用这个帮我对比。[$docx](ref:aabbccddeeff)并且输出文档。",
      );
    });
    expect(richEditor.textContent).toBe("luna-work用这个帮我对比。docx并且输出文档。");

    // 3. Clicking the inline docx token opens SkillDetailDialog
    fireEvent.click(screen.getByRole("button", { name: "docx" }));
    const dialog = await screen.findByRole("dialog", { name: "docx" });
    expect(dialog).toHaveTextContent("Generate structured docx files.");
    fireEvent.click(screen.getByRole("button", { name: "关闭技能详情" }));
  });
});


it("chooses goal mode from the plus menu, keeps the draft and makes Plan mutually exclusive", async () => {
  const api = { listSkills: vi.fn().mockResolvedValue({ skills: [] }), listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
    listMcpServers: vi.fn().mockResolvedValue({ servers: [] }), listSessions: vi.fn().mockResolvedValue({ items: [] }),
    listAgentTypes: vi.fn().mockResolvedValue({ agents: [] }), listWorkspaceDirectory: vi.fn().mockResolvedValue({ entries: [], truncated: false }),
    onInputQuote: vi.fn().mockReturnValue(vi.fn()) };
  Object.defineProperty(window, "eidosRuntime", { configurable: true, writable: true, value: api });
  function Modes() {
    const [mode, setMode] = useState<"execute" | "plan" | "goal">("execute");
    const [input, setInput] = useState("修复现有问题。");
    return <InputContextProvider sessionId="session" workspaceRoot="/workspace" ready onAdd={vi.fn()} onSettings={vi.fn()}>
      <Composer {...defaultProps} input={input} onInputChange={setInput} approvalMode="full_access" onApprovalModeChange={vi.fn()}
        workMode={mode} onWorkModeChange={setMode} />
    </InputContextProvider>;
  }
  render(<Modes />);
  fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
  fireEvent.click(await screen.findByRole("button", { name: "目标模式" }));
  expect(screen.getByRole("button", { name: "退出目标模式" })).toHaveTextContent("目标模式");
  expect(screen.queryByRole("button", { name: "退出 Plan 模式" })).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("修复现有问题。");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  const access = screen.getByRole("button", { name: "审批模式：完全访问" });
  expect(access.compareDocumentPosition(screen.getByRole("button", { name: "退出目标模式" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
  fireEvent.click(await screen.findByRole("button", { name: "Plan 模式" }));
  expect(screen.getByRole("button", { name: "退出 Plan 模式" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "退出目标模式" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "/goal" } });
  fireEvent.click(await screen.findByRole("option", { name: /\/goal/ }));
  expect(screen.getByRole("button", { name: "退出目标模式" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "退出 Plan 模式" })).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("");
});

it("exposes and dispatches /compact, /fork, and /review slash commands through the unified registry", async () => {
  const api = {
    listSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
    listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
    listSessions: vi.fn().mockResolvedValue({ items: [] }),
    listAgentTypes: vi.fn().mockResolvedValue({ agents: [] }),
    listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
    onInputQuote: vi.fn().mockReturnValue(vi.fn()),
  };
  Object.defineProperty(window, "eidosRuntime", { configurable: true, writable: true, value: api });

  const onCompactContext = vi.fn();
  const onForkSession = vi.fn();
  const onOpenReview = vi.fn();
  function SlashHarness() {
    const [input, setInput] = useState("");
    return (
      <InputContextProvider sessionId="session-1" workspaceRoot="/workspace" ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <Composer
          {...defaultProps}
          input={input}
          onInputChange={setInput}
          onCompactContext={onCompactContext}
          onForkSession={onForkSession}
          onOpenReview={onOpenReview}
        />
      </InputContextProvider>
    );
  }

  render(<SlashHarness />);
  const textbox = screen.getByRole("textbox");

  fireEvent.change(textbox, { target: { value: "/compact" } });
  fireEvent.click(await screen.findByRole("option", { name: /\/compact/ }));
  expect(onCompactContext).toHaveBeenCalledTimes(1);

  fireEvent.change(textbox, { target: { value: "/fork" } });
  fireEvent.click(await screen.findByRole("option", { name: /\/fork/ }));
  expect(onForkSession).toHaveBeenCalledTimes(1);

  fireEvent.change(textbox, { target: { value: "/review" } });
  fireEvent.click(await screen.findByRole("option", { name: /\/review/ }));
  expect(onOpenReview).toHaveBeenCalledTimes(1);
});

it("opens the context details dialog on /status without rendering an inline status line, and disables /status when unavailable", async () => {
  const api = {
    listSkills: vi.fn().mockResolvedValue({ skills: [] }),
    listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
    listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
    listSessions: vi.fn().mockResolvedValue({ items: [] }),
    listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
    onInputQuote: vi.fn().mockReturnValue(vi.fn()),
  };
  Object.defineProperty(window, "eidosRuntime", { configurable: true, writable: true, value: api });

  function StatusHarness({
    contextRunId,
    showContextIndicator = true,
  }: {
    contextRunId: string | undefined;
    showContextIndicator?: boolean;
  }) {
    const [input, setInput] = useState("");
    return (
      <InputContextProvider sessionId="session-1" workspaceRoot="/workspace" ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <Composer
          {...defaultProps}
          input={input}
          onInputChange={setInput}
          showContextIndicator={showContextIndicator}
          contextRunId={contextRunId}
          contextUsage={{ activeTokens: 52_300, windowTokens: 1_000_000, percentUsed: 5.2, source: "provider" }}
          contextDetails={{
            runId: contextRunId ?? "run-1",
            measurement: "provider",
            activeTokens: 52_300,
            contextWindowTokens: 1_000_000,
            sections: [{ name: "conversation", tokens: 52_300 }],
            cacheReadTokens: 12_500,
            cacheHitRatePercent: 8.9,
          }}
        />
      </InputContextProvider>
    );
  }

  const view = render(<StatusHarness contextRunId="run-1" />);
  const textbox = screen.getByRole("textbox");

  fireEvent.change(textbox, { target: { value: "/status" } });
  fireEvent.click(await screen.findByRole("option", { name: /\/status/ }));

  const dialog = await screen.findByRole("dialog", { name: "上下文详情" });
  expect(dialog).toBeInTheDocument();
  expect(within(dialog).getByText(/已使用 52\.3K\/ 1M/)).toBeInTheDocument();
  expect(within(dialog).queryByText(/缓存命中/)).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "压缩上下文" })).toBeNull();
  expect(screen.queryByText(/session-1 ·/)).toBeNull();
  expect(screen.queryByText(/暂无上下文统计/)).toBeNull();

  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "上下文详情" })).toBeNull());

  view.rerender(<StatusHarness contextRunId={undefined} showContextIndicator={false} />);
  fireEvent.change(textbox, { target: { value: "/status" } });
  const disabledOption = await screen.findByRole("option", { name: /\/status/ });
  expect(disabledOption).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(disabledOption);
  expect(screen.queryByRole("dialog", { name: "上下文详情" })).toBeNull();
  expect(screen.queryByText(/session-1 ·/)).toBeNull();
});

describe("Composer structured query copy and paste", () => {
  const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  beforeEach(() => {
    clearQueryClipboardMirror();
  });

  afterEach(() => {
    clearQueryClipboardMirror();
    if (runtimeDescriptor) Object.defineProperty(window, "eidosRuntime", runtimeDescriptor);
    else delete (window as Partial<Window>).eidosRuntime;
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    else delete (navigator as Partial<Navigator>).clipboard;
  });

  function renderDraftComposer(apiOverrides: Record<string, unknown> = {}, referenceCatalog: InputReference[] = []) {
    const refById = new Map([composerReference, ...referenceCatalog].map((ref) => [ref.id, ref]));
    const api = {
      readInputDraft: vi.fn().mockResolvedValue({ text: "", references: [] }),
      writeInputDraft: vi.fn().mockResolvedValue({ text: "", references: [] }),
      readInput: vi.fn(async (id: string) => {
        const matched = refById.get(id);
        if (!matched) throw new Error("RESOURCE_NOT_FOUND");
        return { reference: matched, text: "ok" };
      }),
      readSession: vi.fn().mockResolvedValue({ session: { id: "hist-1" } }),
      listSkills: vi.fn().mockResolvedValue({ skills: [] }),
      listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
      listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
      listSessions: vi.fn().mockResolvedValue({ items: [] }),
      listAgentTypes: vi.fn().mockResolvedValue({ agents: [] }),
      listWorkspaceDirectory: vi.fn().mockResolvedValue({ entries: [], truncated: false }),
      onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      ...apiOverrides,
    };
    Object.defineProperty(window, "eidosRuntime", { configurable: true, writable: true, value: api });

    function Harness({ storageReady = true }: { storageReady?: boolean }) {
      const drafts = useInputDrafts("session-1", storageReady);
      const draft = drafts.drafts["session-1"] ?? { text: "", references: [] };
      return (
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready={drafts.ready}
          currentText={draft.text}
          currentReferences={draft.references}
          onAdd={drafts.add}
          onInsert={drafts.insert}
          onPasteQuery={drafts.paste}
          onSettings={vi.fn()}
        >
          <Composer
            {...defaultProps}
            draftReady={drafts.ready}
            input={draft.text}
            references={draft.references}
            onInputChange={(text) => drafts.update("session-1", (prev) => ({ ...prev, text }))}
            onRemoveReference={(id) => drafts.update("session-1", (prev) => ({
              ...prev,
              text: removeInlineReferenceTokenById(prev.text, id),
              references: prev.references.filter((r) => r.id !== id),
            }))}
          />
        </InputContextProvider>
      );
    }

    return render(<Harness />);
  }

  it("restores copied sent query with shelf and inline references into an empty textarea Composer", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const agentRef: InputReference = {
      ...composerReference,
      id: "111122223333" + "0".repeat(52),
      kind: "agent",
      label: "researcher",
      source: "researcher",
      status: "selection",
    };
    const historyRef: InputReference = {
      ...composerReference,
      id: "444455556666" + "1".repeat(52),
      kind: "history",
      label: "前期讨论",
      source: "hist-1",
    };
    const fileRef: InputReference = {
      ...composerReference,
      id: "777788889999" + "2".repeat(52),
      kind: "file",
      label: "notes.txt",
      source: "/workspace/notes.txt",
    };

    const { container } = renderDraftComposer({
      listAgentTypes: vi.fn().mockResolvedValue({
        agents: [{ name: "researcher", source: "r.toml", enabled: true, available: true, definitionVersion: agentRef.sha256 }],
      }),
    }, [fileRef, agentRef, historyRef]);

    const textarea = await waitFor(() => screen.getByRole("textbox")) as HTMLTextAreaElement;
    await writeQueryToClipboard(
      `使用 [@researcher](ref:${agentRef.id.slice(0, 12)}) 结合 [@前期讨论](ref:${historyRef.id.slice(0, 12)})`,
      [fileRef, agentRef, historyRef],
    );

    fireEvent.paste(textarea, {
      clipboardData: {
        getData: (type: string) => type === "text/plain" ? "[文件: notes.txt]\n使用 @researcher 结合 @前期讨论" : "",
        setData: vi.fn(),
        files: [],
      },
    });

    await waitFor(() => {
      expect(container.querySelector(".composer .composer-rich-editor")).not.toBeNull();
    });
    expect(screen.getByRole("button", { name: "移除 notes.txt" })).toBeInTheDocument();
    expect(container.querySelector(`[data-shelf-ref-id="${fileRef.id}"]`)).not.toBeNull();
    expect(screen.getByRole("button", { name: "researcher" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "前期讨论" })).toBeInTheDocument();
  });

  it("supports InlineRichEditor copy, cross-session paste, Shift+Paste plain text, and invalid/overflow degradation", async () => {
    const agentRef: InputReference = {
      ...composerReference,
      id: "aaaa1111bbbb" + "0".repeat(52),
      kind: "agent",
      label: "researcher",
      source: "researcher",
      status: "selection",
    };
    const staleAgent: InputReference = {
      ...composerReference,
      id: "cccc2222dddd" + "1".repeat(52),
      kind: "agent",
      label: "stale-agent",
      source: "stale-agent",
      sha256: "f".repeat(64),
      status: "selection",
    };

    const { container } = renderDraftComposer({
      readInputDraft: vi.fn().mockResolvedValue({
        text: `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析`,
        references: [agentRef],
      }),
      listAgentTypes: vi.fn().mockResolvedValue({
        agents: [
          { name: "researcher", source: "r.toml", enabled: true, available: true, definitionVersion: agentRef.sha256 },
          { name: "stale-agent", source: "s.toml", enabled: true, available: true, definitionVersion: "e".repeat(64) },
        ],
      }),
    }, [agentRef, staleAgent]);

    const richEditor = await waitFor(() => {
      const el = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Copy entire richEditor content
    setInlineEditorSelectionOffsets(richEditor, 0, `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析`.length);
    const copiedStore = new Map<string, string>();
    fireEvent.copy(richEditor, {
      clipboardData: {
        getData: (t: string) => copiedStore.get(t) ?? "",
        setData: (t: string, v: string) => { copiedStore.set(t, v); },
      },
    });
    expect(copiedStore.get("text/plain")).toBe("@researcher 分析");
    expect(copiedStore.has(QUERY_CLIPBOARD_MIME)).toBe(true);

    // Ctrl+Shift+V pastes plain text only without triggering structured degradation
    fireEvent.keyDown(richEditor, { key: "V", ctrlKey: true, shiftKey: true });
    setInlineEditorSelectionOffsets(
      richEditor,
      `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析`.length,
      `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析`.length,
    );
    fireEvent.paste(richEditor, {
      clipboardData: {
        getData: (type: string) => copiedStore.get(type) ?? "",
        setData: vi.fn(),
        files: [],
      },
    });
    expect(richEditor.textContent).toBe("researcher 分析@researcher 分析");

    // Paste stale agent payload -> degrades stale agent to plain text + shows warning toast
    const stalePayload = buildQueryClipboardPayload(
      ` [@stale-agent](ref:${staleAgent.id.slice(0, 12)})`,
      [staleAgent],
    );
    const endOffset = `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析@researcher 分析`.length;
    setInlineEditorSelectionOffsets(richEditor, endOffset, endOffset);
    fireEvent.paste(richEditor, {
      clipboardData: {
        getData: (type: string) => type === QUERY_CLIPBOARD_MIME ? serializeQueryClipboardPayload(stalePayload) : "",
        setData: vi.fn(),
        files: [],
      },
    });

    await waitFor(() => {
      expect(screen.getByText("部分引用已更新或不可用，已降级为纯文本。")).toBeInTheDocument();
    });
    expect(richEditor.textContent).toBe("researcher 分析@researcher 分析 @stale-agent");
  });

  it("omits structured MIME on pure-text copy from InlineRichEditor and keeps tokens intact across rapid double async paste", async () => {
    const agentRef: InputReference = {
      ...composerReference,
      id: "dddd1111eeee" + "0".repeat(52),
      kind: "agent",
      label: "researcher",
      source: "researcher",
      status: "selection",
    };
    const { container } = renderDraftComposer({
      readInputDraft: vi.fn().mockResolvedValue({
        text: `[@researcher](ref:${agentRef.id.slice(0, 12)}) 纯文本片段`,
        references: [agentRef],
      }),
      listAgentTypes: vi.fn().mockResolvedValue({
        agents: [{ name: "researcher", source: "r.toml", enabled: true, available: true, definitionVersion: agentRef.sha256 }],
      }),
    }, [agentRef]);

    const richEditor = await waitFor(() => {
      const el = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Copy only "纯文本片段" (no inline tokens) -> does NOT emit QUERY_CLIPBOARD_MIME
    const prefixLen = `[@researcher](ref:${agentRef.id.slice(0, 12)}) `.length;
    const totalLen = prefixLen + "纯文本片段".length;
    setInlineEditorSelectionOffsets(richEditor, prefixLen, totalLen);
    const plainStore = new Map<string, string>();
    fireEvent.copy(richEditor, {
      clipboardData: {
        getData: (t: string) => plainStore.get(t) ?? "",
        setData: (t: string, v: string) => { plainStore.set(t, v); },
      },
    });
    expect(plainStore.get("text/plain")).toBe("纯文本片段");
    expect(plainStore.has(QUERY_CLIPBOARD_MIME)).toBe(false);

    // Rapid consecutive async pastes at the same selection do not tear inline tokens and close open picker
    const token = `[@researcher](ref:${agentRef.id.slice(0, 12)})`;
    const payload = buildQueryClipboardPayload(token, [agentRef]);
    // Open picker via "+" button, then paste directly into richEditor -> picker closes and tokens stay intact
    fireEvent.click(screen.getByRole("button", { name: "添加引用" }));
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
    setInlineEditorSelectionOffsets(richEditor, totalLen, totalLen);
    fireEvent.paste(richEditor, {
      clipboardData: {
        getData: (type: string) => type === QUERY_CLIPBOARD_MIME ? serializeQueryClipboardPayload(payload) : "",
        setData: vi.fn(),
        files: [],
      },
    });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.paste(richEditor, {
      clipboardData: {
        getData: (type: string) => type === QUERY_CLIPBOARD_MIME ? serializeQueryClipboardPayload(payload) : "",
        setData: vi.fn(),
        files: [],
      },
    });

    await waitFor(() => {
      expect(richEditor.textContent).toBe("researcher 纯文本片段researcherresearcher");
    });
  });

  describe("long pasted text", () => {
    const longText = Array.from({ length: 201 }, (_, index) => `日志第 ${index + 1} 行`).join("\n");
    const pastedReference: InputReference = {
      ...composerReference,
      id: "9".repeat(64),
      kind: "text",
      label: "粘贴文本 1.txt",
      source: "clipboard:text",
      size: new TextEncoder().encode(longText).byteLength,
    };
    const plainClipboard = (text: string) => ({
      getData: (type: string) => type === "text/plain" ? text : "",
      setData: vi.fn(),
      files: [],
    });

    it("keeps a long textarea paste as a pasted text card instead of message text", async () => {
      const prepareInput = vi.fn().mockResolvedValue(pastedReference);
      renderDraftComposer({ prepareInput }, [pastedReference]);
      const textarea = await waitFor(() => screen.getByRole("textbox")) as HTMLTextAreaElement;

      const accepted = fireEvent.paste(textarea, { clipboardData: plainClipboard(longText) });

      expect(accepted).toBe(false);
      await waitFor(() => expect(screen.getByRole("button", { name: "移除 粘贴文本 1.txt" })).toBeInTheDocument());
      expect(prepareInput).toHaveBeenCalledWith({
        kind: "text",
        source: "clipboard:text",
        origin: "clipboard",
        label: "粘贴文本 1.txt",
        text: longText,
        sessionId: "session-1",
      });
      expect(textarea.value).toBe("");
    });

    it("keeps short pastes and Shift paste as message text", async () => {
      const prepareInput = vi.fn().mockResolvedValue(pastedReference);
      renderDraftComposer({ prepareInput });
      const textarea = await waitFor(() => screen.getByRole("textbox")) as HTMLTextAreaElement;

      expect(fireEvent.paste(textarea, { clipboardData: plainClipboard("短文本") })).toBe(true);
      fireEvent.keyDown(textarea, { key: "V", metaKey: true, shiftKey: true });
      expect(fireEvent.paste(textarea, { clipboardData: plainClipboard(longText) })).toBe(true);
      expect(prepareInput).not.toHaveBeenCalled();
    });

    it("converts a long paste in the inline editor without changing its text", async () => {
      const agentRef: InputReference = {
        ...composerReference,
        id: "abab1212cdcd" + "0".repeat(52),
        kind: "agent",
        label: "researcher",
        source: "researcher",
        status: "selection",
      };
      const initial = `[@researcher](ref:${agentRef.id.slice(0, 12)}) 分析`;
      const prepareInput = vi.fn().mockResolvedValue(pastedReference);
      const { container } = renderDraftComposer({
        prepareInput,
        readInputDraft: vi.fn().mockResolvedValue({ text: initial, references: [agentRef] }),
      }, [agentRef, pastedReference]);
      const richEditor = await waitFor(() => {
        const el = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      setInlineEditorSelectionOffsets(richEditor, initial.length, initial.length);

      fireEvent.paste(richEditor, { clipboardData: plainClipboard(longText) });

      await waitFor(() => expect(screen.getByRole("button", { name: "移除 粘贴文本 1.txt" })).toBeInTheDocument());
      expect(prepareInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "text", text: longText }));
      expect(richEditor.textContent).toBe("researcher 分析");
    });

    it("refuses a paste over the reference size limit with a visible error", async () => {
      const prepareInput = vi.fn().mockResolvedValue(pastedReference);
      renderDraftComposer({ prepareInput });
      const textarea = await waitFor(() => screen.getByRole("textbox")) as HTMLTextAreaElement;

      fireEvent.paste(textarea, { clipboardData: plainClipboard("界".repeat(200_000)) });

      expect(await screen.findByText("粘贴的文本太长，请保存为文件后再添加。")).toBeInTheDocument();
      expect(prepareInput).not.toHaveBeenCalled();
      expect(textarea.value).toBe("");
    });
  });

  describe("Session drag-and-drop into Composer", () => {
    afterEach(() => {
      clearActiveSessionDrag();
    });

    function createSessionDataTransfer(sessionId: string, title: string) {
      const payload = serializeSessionDragPayload({ sessionId, title });
      return {
        types: [EIDOS_SESSION_DRAG_MIME],
        files: [],
        dropEffect: "none",
        getData: vi.fn((type: string) => (type === EIDOS_SESSION_DRAG_MIME ? payload : "")),
      };
    }

    it("highlights .composer while dragging another session and inserts history reference on drop in textarea mode", async () => {
      const historyRef: InputReference = {
        ...composerReference,
        id: "999988887777" + "0".repeat(52),
        kind: "history",
        label: "查看抖音CLI工具",
        source: "session-other",
      };
      const prepareInput = vi.fn().mockResolvedValue(historyRef);
      const { container } = renderDraftComposer({ prepareInput }, [historyRef]);

      const textarea = await waitFor(() => screen.getByRole("textbox")) as HTMLTextAreaElement;
      const form = container.querySelector(".composer") as HTMLFormElement;
      expect(form).not.toHaveClass("composer--session-drop-ready");

      act(() => {
        setActiveSessionDrag({ sessionId: "session-other", title: "查看抖音CLI工具" });
      });
      await waitFor(() => expect(form).toHaveClass("composer--session-drop-ready"));

      const dt = createSessionDataTransfer("session-other", "查看抖音CLI工具");
      fireEvent.dragEnter(form, { dataTransfer: dt });
      expect(form).toHaveClass("composer--session-drop-active");

      fireEvent.dragOver(form, { dataTransfer: dt });
      expect(dt.dropEffect).toBe("copy");

      fireEvent.dragLeave(form, { dataTransfer: dt });
      expect(form).not.toHaveClass("composer--session-drop-active");

      fireEvent.dragEnter(form, { dataTransfer: dt });
      fireEvent.drop(form, { dataTransfer: dt });

      await waitFor(() => {
        expect(prepareInput).toHaveBeenCalledWith({
          kind: "history",
          source: "session-other",
          sessionId: "session-1",
        });
      });
      await waitFor(() => {
        expect(container.querySelector(".composer .composer-rich-editor")).not.toBeNull();
      });
      expect(screen.getByRole("button", { name: "查看抖音CLI工具" })).toBeInTheDocument();
      expect(form).not.toHaveClass("composer--session-drop-ready");
      expect(form).not.toHaveClass("composer--session-drop-active");
      expect(textarea.isConnected).toBe(false);
    });

    it("inserts dragged session at caret position inside InlineRichEditor", async () => {
      const existingHistoryRef: InputReference = {
        ...composerReference,
        id: "aaaa11112222" + "0".repeat(52),
        kind: "history",
        label: "旧对话",
        source: "session-old",
      };
      const addedHistoryRef: InputReference = {
        ...composerReference,
        id: "bbbb33334444" + "1".repeat(52),
        kind: "history",
        label: "查看抖音CLI工具",
        source: "session-other",
      };
      const initial = `结合 [@旧对话](ref:${existingHistoryRef.id.slice(0, 12)}) 和 `;
      const prepareInput = vi.fn().mockResolvedValue(addedHistoryRef);
      const { container } = renderDraftComposer({
        prepareInput,
        readInputDraft: vi.fn().mockResolvedValue({ text: initial, references: [existingHistoryRef] }),
      }, [existingHistoryRef, addedHistoryRef]);

      const richEditor = await waitFor(() => {
        const el = container.querySelector(".composer .composer-rich-editor") as HTMLDivElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      setInlineEditorSelectionOffsets(richEditor, initial.length, initial.length);

      const form = container.querySelector(".composer") as HTMLFormElement;
      const dt = createSessionDataTransfer("session-other", "查看抖音CLI工具");
      act(() => {
        setActiveSessionDrag({ sessionId: "session-other", title: "查看抖音CLI工具" });
      });
      fireEvent.drop(form, { dataTransfer: dt, clientX: 10, clientY: 10 });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "查看抖音CLI工具" })).toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: "旧对话" })).toBeInTheDocument();
    });

    it("rejects self-drop of the active session and does not call prepareInput", async () => {
      const prepareInput = vi.fn();
      const { container } = renderDraftComposer({ prepareInput });
      await waitFor(() => screen.getByRole("textbox"));
      const form = container.querySelector(".composer") as HTMLFormElement;

      act(() => {
        setActiveSessionDrag({ sessionId: "session-1", title: "当前会话" });
      });
      expect(form).not.toHaveClass("composer--session-drop-ready");

      const dt = createSessionDataTransfer("session-1", "当前会话");
      fireEvent.dragOver(form, { dataTransfer: dt });
      expect(dt.dropEffect).toBe("none");
      expect(form).not.toHaveClass("composer--session-drop-active");

      fireEvent.drop(form, { dataTransfer: dt });
      expect(prepareInput).not.toHaveBeenCalled();
    });

    it("rejects session drop when draftReady is false or isSubmitting is true", async () => {
      const prepareInput = vi.fn();
      const addSpy = vi.fn();
      const { container, rerender } = render(
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready={true}
          onAdd={addSpy}
          onSettings={vi.fn()}
        >
          <Composer {...defaultProps} draftReady={false} />
        </InputContextProvider>,
      );
      window.eidosRuntime = { prepareInput } as unknown as NonNullable<typeof window.eidosRuntime>;

      const form = container.querySelector(".composer") as HTMLFormElement;
      const dt = createSessionDataTransfer("session-other", "查看抖音CLI工具");
      act(() => {
        setActiveSessionDrag({ sessionId: "session-other", title: "查看抖音CLI工具" });
      });

      fireEvent.dragOver(form, { dataTransfer: dt });
      expect(dt.dropEffect).toBe("none");
      fireEvent.drop(form, { dataTransfer: dt });
      expect(prepareInput).not.toHaveBeenCalled();

      rerender(
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready={true}
          onAdd={addSpy}
          onSettings={vi.fn()}
        >
          <Composer {...defaultProps} draftReady={true} isSubmitting={true} />
        </InputContextProvider>,
      );
      const dt2 = createSessionDataTransfer("session-other", "查看抖音CLI工具");
      act(() => {
        setActiveSessionDrag({ sessionId: "session-other", title: "查看抖音CLI工具" });
      });
      fireEvent.dragOver(form, { dataTransfer: dt2 });
      expect(dt2.dropEffect).toBe("none");
      fireEvent.drop(form, { dataTransfer: dt2 });
      expect(prepareInput).not.toHaveBeenCalled();
    });

    it("lets Files drag bubble to InputDropZone and ignores plain text drops", async () => {
      const prepareInput = vi.fn().mockResolvedValue(composerReference);
      window.eidosRuntime = {
        prepareInput,
        inputPathForFile: vi.fn((file: File) => `/workspace/${file.name}`),
      } as unknown as NonNullable<typeof window.eidosRuntime>;

      const { container } = render(
        <InputContextProvider
          sessionId="session-1"
          workspaceRoot="/workspace"
          ready={true}
          onAdd={vi.fn()}
          onSettings={vi.fn()}
        >
          <InputDropZone>
            <Composer {...defaultProps} />
          </InputDropZone>
        </InputContextProvider>,
      );

      const form = container.querySelector(".composer") as HTMLFormElement;
      const file = new File(["hello"], "notes.txt", { type: "text/plain" });
      const fileDt = { types: ["Files"], files: [file], dropEffect: "none" };
      fireEvent.dragEnter(form, { dataTransfer: fileDt });
      fireEvent.drop(form, { dataTransfer: fileDt });

      await waitFor(() => {
        expect(prepareInput).toHaveBeenCalledWith({
          kind: "file",
          source: "/workspace/notes.txt",
          sessionId: "session-1",
        });
      });

      prepareInput.mockClear();
      const plainDt = {
        types: ["text/plain"],
        files: [],
        dropEffect: "none",
        getData: vi.fn(() => "ordinary text"),
      };
      fireEvent.dragOver(form, { dataTransfer: plainDt });
      fireEvent.drop(form, { dataTransfer: plainDt });
      expect(prepareInput).not.toHaveBeenCalled();
    });
  });
});
