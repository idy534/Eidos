import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EidosRuntimeAPI } from "../contracts.js";
import { PERSONAL_NAME_KEY } from "../components/personal/personal-name.js";
import { PersonalPage } from "./PersonalPage.js";
import { usePersonal } from "./usePersonal.js";

const approve = vi.fn();
const reject = vi.fn();
const openSession = vi.fn();
const openAutomation = vi.fn();

const work = {
  id: "w",
  sessionId: "s",
  title: "构建检查",
  location: "/repo",
  status: "waiting_approval",
  runId: "r",
  approvalMode: "manual",
  updatedAt: Date.now(),
  revision: 2,
  completed: false,
  needsCheck: false,
  worktree: false,
  summary: "正在等待确认写入构建脚本变更。",
  files: [],
};

const doneWork = {
  id: "w2",
  sessionId: "s2",
  title: "竞品调研",
  location: "/repo",
  status: "succeeded",
  runId: "r2",
  approvalMode: "manual",
  updatedAt: Date.now() - 1000,
  revision: 1,
  completed: true,
  needsCheck: false,
  worktree: false,
  summary: "已完成竞品结构对比并输出 Markdown 文档。",
  files: [],
};

const request = {
  id: "a",
  sessionId: "s",
  runId: "r",
  itemId: "i",
  toolCallId: "t",
  kind: "file_change",
  summary: "确认写入",
  diff: "+ note",
};

const baseSnapshot = {
  works: [work],
  approvals: [
    {
      id: "hist-1",
      workId: "w2",
      workTitle: "竞品调研",
      sessionId: "s2",
      runId: "r2",
      status: "approved",
      kind: "command_execution",
      title: "执行构建验证",
      detail: "/repo",
      command: "pnpm build",
      createdAt: Date.now() - 3_600_000,
      decidedAt: Date.now() - 3_500_000,
    },
  ],
  entries: [
    { id: "w", seq: 1, kind: "user", text: "检查构建", state: "sent", workId: "w", runId: "r", createdAt: 1 },
    {
      id: "m",
      seq: 2,
      kind: "user",
      text: "只检查日志",
      state: "held",
      workId: "w",
      runId: "r",
      createdAt: 2,
      attemptId: "held",
      prompt: "待投递",
    },
  ],
};

let currentSnapshot: Record<string, unknown> = baseSnapshot;
const personal = vi.fn(async (method: string) => (method === "personal/read" ? currentSnapshot : { id: "w" }));
const cancelRun = vi.fn();
const automation = vi.fn(async () => ({
  items: [
    {
      id: "auto-1",
      revision: 1,
      name: "每日构建巡检",
      status: "ACTIVE",
      kind: "recurring",
      schedule: { kind: "cron", expression: "0 9 * * *" },
      target: { kind: "projectless" },
      model: { modelId: "deepseek-flash" },
      approvalMode: "manual",
      nextRunAt: Date.now() + 3_600_000,
    },
  ],
}));

function Harness({ pendingApprovals = [request] }: { pendingApprovals?: unknown[] }) {
  const controller = usePersonal(true, true);
  const props = {
    controller,
    ready: true,
    projects: [],
    sessions: [],
    openSession,
    onOpenAutomation: openAutomation,
    settings: vi.fn(),
    modelSettings: vi.fn(),
    createProject: vi.fn(),
    approval: {
      approvals: pendingApprovals,
      respondingApprovalIds: new Set(),
      respondingKindByApprovalId: {},
      expiredApprovalIds: new Set(),
      errorsByApprovalId: {},
    },
    approvals: { approve, reject },
    model: {
      selectedModelId: "deepseek-flash",
      list: { models: [{ id: "deepseek-flash", name: "Flash", vendor: "DeepSeek", provider: "deepseek" }] },
    },
    models: { selectModel: vi.fn() },
  } as unknown as Parameters<typeof PersonalPage>[0];
  return <PersonalPage {...props} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.removeItem(PERSONAL_NAME_KEY);
  currentSnapshot = baseSnapshot;
  window.eidosRuntime = {
    personal,
    cancelRun,
    automation,
    onNotification: () => vi.fn(),
    readSession: async () => ({
      runs: [{ id: "r", status: "waiting_approval", allowedActions: ["approve", "reject"] }],
    }),
    readInputDraft: async () => ({ text: "", references: [] }),
    writeInputDraft: vi.fn(async () => ({})),
    readWorkspaceFilePreview: vi.fn(async () => ({
      path: "docs/report.md",
      kind: "markdown",
      sizeBytes: 240,
      truncated: false,
      content: "# 调研结论\n核心差异整理如下",
    })),
    prepareWorkspacePreview: vi.fn(async () => "eidos-preview://cover.png"),
    releaseWorkspacePreview: vi.fn(async () => undefined),
  } as unknown as EidosRuntimeAPI;
});

describe("Personal desktop", () => {
  it("keeps the real composer mounted while a work waits for approval", async () => {
    render(<Harness />);
    const button = await screen.findByRole("button", { name: "批准" });
    const input = screen.getByRole("textbox");
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: "可以" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(personal).toHaveBeenCalledWith("personal/send", expect.objectContaining({ text: "可以", intent: "auto" })),
    );
    expect(approve).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(approve).toHaveBeenCalledWith(request);
  });

  it("keeps draft and target separate, withdraws only the held message", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByText("撤回补充"));
    expect(personal).toHaveBeenCalledWith(
      "personal/cancel",
      expect.objectContaining({ messageId: "m", attemptId: "held" }),
    );
    expect(cancelRun).not.toHaveBeenCalled();
    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "只读" } });
    fireEvent.click(screen.getByText("补充"));
    expect(editor).toHaveValue("只读");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() =>
      expect(personal).toHaveBeenCalledWith(
        "personal/send",
        expect.objectContaining({
          text: "只读",
          targetWorkId: "w",
          expectedRevision: 2,
          intent: "follow",
        }),
      ),
    );
  });

  it("expands the activity drawer from the unified capsule, opens the actual Session and closes with Escape", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    fireEvent.click(screen.getByRole("button", { name: /构建检查 需要审批/ }));
    expect(openSession).toHaveBeenCalledWith("s");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("活动列表")).toBeNull();
  });

  it("opens the approvals tab from the capsule and shows live pending approvals plus SQLite history", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "审批 · 1" }));
    expect(screen.getByText("待你批准")).toBeInTheDocument();
    expect(screen.getByText("批准记录")).toBeInTheDocument();
    expect(screen.getByText("执行构建验证")).toBeInTheDocument();
    expect(screen.getByText("已允许")).toBeInTheDocument();
  });

  it("filters activities and loads scheduled automations when toggled", async () => {
    currentSnapshot = { ...baseSnapshot, works: [work, doneWork] };
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    fireEvent.click(screen.getByRole("button", { name: "筛选活动" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "已完成" }));
    expect(screen.queryByRole("button", { name: /构建检查 需要审批/ })).toBeNull();
    expect(screen.getByRole("button", { name: /竞品调研 已完成/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "筛选活动" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "显示已安排的活动" }));
    await waitFor(() => expect(automation).toHaveBeenCalled());
    const scheduledBtn = await screen.findByText("每日构建巡检");
    fireEvent.click(scheduledBtn);
    expect(openAutomation).toHaveBeenCalledWith("auto-1");
  });

  it("supports first-entry conversational naming and updates header without blocking chat", async () => {
    currentSnapshot = { works: [], entries: [], approvals: [] };
    render(<Harness pendingApprovals={[]} />);
    const slip = await screen.findByRole("button", { name: /叫你「小耀」/ });
    fireEvent.click(slip);
    expect(window.localStorage.getItem(PERSONAL_NAME_KEY)).toBe("小耀");
    expect(screen.getByRole("button", { name: /小耀 · 打开资料与活动/ })).toBeInTheDocument();

    const input = screen.getByRole("textbox");
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: "帮我查一下版本" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(personal).toHaveBeenCalledWith(
        "personal/send",
        expect.objectContaining({ text: "帮我查一下版本", intent: "auto" }),
      ),
    );
  });

  it("renders inline document preview card and standalone image bubble for delivered files", async () => {
    currentSnapshot = {
      works: [doneWork],
      approvals: [],
      entries: [
        {
          id: "res-1",
          seq: 1,
          kind: "result",
          text: "成果发在这里了。",
          workId: "w2",
          runId: "r2",
          createdAt: Date.now(),
          files: [
            {
              path: "docs/report.md",
              title: "调研报告",
              executionRoot: "/repo",
              version: "v1",
              sizeBytes: 240,
              itemId: "item-1",
              runId: "r2",
            },
            {
              path: "assets/cover.png",
              title: "封面预览",
              executionRoot: "/repo",
              version: "v1",
              sizeBytes: 1024,
              itemId: "item-2",
              runId: "r2",
            },
          ],
        },
      ],
    };
    render(<Harness pendingApprovals={[]} />);
    const docCard = await screen.findByRole("button", { name: /调研报告/ });
    expect(screen.queryByRole("button", { name: "竞品调研" })).toBeNull();
    fireEvent.click(docCard);
    expect(openSession).toHaveBeenCalledWith("s2", expect.objectContaining({ path: "docs/report.md" }));

    const imgBtn = await screen.findByRole("button", { name: "查看图片 封面预览" });
    await waitFor(() => expect(imgBtn.querySelector("img")).not.toBeNull());
    fireEvent.click(imgBtn);
    expect(screen.getByRole("dialog", { name: "封面预览 图片预览" })).toBeInTheDocument();
  });
});
