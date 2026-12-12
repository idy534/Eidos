import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EidosRuntimeAPI } from "../contracts.js";
import { PersonalPage } from "./PersonalPage.js";
import { usePersonal } from "./usePersonal.js";

const approve = vi.fn();
const reject = vi.fn();
const openSession = vi.fn();
const work = {
  id: "w",
  sessionId: "s",
  title: "构建检查",
  location: "/repo",
  status: "waiting_approval",
  runId: "r",
  approvalMode: "manual",
  updatedAt: 1,
  revision: 2,
  completed: false,
  needsCheck: false,
  worktree: false,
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
const snapshot = {
  works: [work],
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
const personal = vi.fn(async (method: string) => (method === "personal/read" ? snapshot : { id: "w" }));
const cancelRun = vi.fn();
function Harness() {
  const controller = usePersonal(true, true);
  const props = {
    controller,
    ready: true,
    projects: [],
    sessions: [],
    openSession,
    settings: vi.fn(),
    modelSettings: vi.fn(),
    createProject: vi.fn(),
    approval: {
      approvals: [request],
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
  window.eidosRuntime = {
    personal,
    cancelRun,
    onNotification: () => vi.fn(),
    readSession: async () => ({
      runs: [{ id: "r", status: "waiting_approval", allowedActions: ["approve", "reject"] }],
    }),
    readInputDraft: async () => ({ text: "", references: [] }),
    writeInputDraft: vi.fn(async () => ({})),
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
  it("expands the work list, opens the actual Session and closes with Escape", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByText("工作 · 1"));
    fireEvent.click(screen.getByRole("button", { name: /构建检查 需要审批/ }));
    expect(openSession).toHaveBeenCalledWith("s");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("工作列表")).toBeNull();
  });
});
