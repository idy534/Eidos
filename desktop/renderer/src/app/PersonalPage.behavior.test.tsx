import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { EidosRuntimeAPI } from "../contracts.js";
import { PERSONAL_NAME_KEY } from "../components/personal/personal-name.js";
import { revealFileLabel } from "../platform.js";
import { PersonalPage } from "./PersonalPage.js";
import { usePersonal } from "./usePersonal.js";
import { PERSONAL_MODEL_KEY } from "./usePersonalModel.js";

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
type SavedPersonalization = { revision: number; preferences: Record<string, unknown> };
let savedPersonalization: SavedPersonalization = { revision: 0, preferences: {} };
const notificationListeners = new Set<(notification: { method: string; params: unknown }) => void>();
const readPersonalization = vi.fn(async () => savedPersonalization);
const savePersonalization = vi.fn(async (request: { expectedRevision: number; preferences: Record<string, unknown> }) => {
  if (request.expectedRevision !== savedPersonalization.revision) throw new Error("PERSONALIZATION_CONFLICT");
  savedPersonalization = { revision: savedPersonalization.revision + 1, preferences: request.preferences };
  return savedPersonalization;
});
function setRuntimeName(assistantName: string) {
  savedPersonalization = {
    revision: savedPersonalization.revision + 1,
    preferences: { ...savedPersonalization.preferences, assistantName },
  };
}
const defaultPersonal = async (method: string, params?: { activityId?: string; operationId?: string; visibleThroughSeq?: number }) => {
  if (method === "personal/listActivities" || method === "personal/readActivity") {
    const items = (currentSnapshot.works as typeof work[]).map((w) => ({
      ...w, id: w.runId, workId: w.id, createdAt: w.updatedAt,
    }));
    items.push({ ...work, id: "old", workId: "w", createdAt: 1, title: "第一轮检查", status: "succeeded" });
    if (method === "personal/listActivities") return { items };
    return {
      activity: items.find((row) => row.id === params?.activityId), files: [],
      steps: [{ id: "step", kind: "user_message", status: "completed", text: params?.activityId === "old" ? "旧要求" : "本轮要求" }],
    };
  }
  if (method === "personal/reset") {
    currentSnapshot = { works: [], entries: [], approvals: [] };
    setRuntimeName("");
    return { id: "reset" };
  }
  return method === "personal/read" ? currentSnapshot : { id: "w" };
};
const personal = vi.fn<(method: string, params?: { visibleThroughSeq?: number; operationId?: string }) => Promise<unknown>>(defaultPersonal);
const cancelRun = vi.fn();
const defaultAutomations = [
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
];
let scheduled: unknown[] = defaultAutomations;
// One page holds 20 items, oldest first, as in Runtime.
const automation = vi.fn(async ({ command }: { command: { cursor?: string } }) => {
  const start = Number(command.cursor ?? 0);
  const end = start + 20;
  return { items: scheduled.slice(start, end), nextCursor: end < scheduled.length ? String(end) : null };
});
const readSession = vi.fn();
const openSettings = vi.fn();

const models = [
  { id: "deepseek-flash", name: "Flash", vendor: "DeepSeek", provider: "deepseek" },
  { id: "deepseek-pro", name: "Pro", vendor: "DeepSeek", provider: "deepseek" },
];
let attention: number;

type Live = NonNullable<Parameters<typeof usePersonal>[2]>;
const NO_LIVE: Live = { approvals: [], expiredApprovalIds: new Set() };

function pageProps(controller: ReturnType<typeof usePersonal>, live = NO_LIVE, sharedModel = "deepseek-flash") {
  return {
    controller,
    ready: true,
    projects: [],
    sessions: [],
    openSession,
    onOpenAutomation: openAutomation,
    settings: openSettings,
    modelSettings: vi.fn(),
    createProject: vi.fn(),
    approval: { ...live, respondingApprovalIds: new Set(), respondingKindByApprovalId: {}, errorsByApprovalId: {} },
    approvals: { approve, reject },
    model: { selectedModelId: sharedModel, reasoningFor: () => undefined, list: { models } },
    models: { selectModel: vi.fn() },
  } as unknown as Parameters<typeof PersonalPage>[0];
}

function Harness({ pendingApprovals = [request], sharedModel, onReset }: {
  pendingApprovals?: unknown[]; sharedModel?: string; onReset?: (sessionIds: string[]) => void;
}) {
  const live = { approvals: pendingApprovals, expiredApprovalIds: new Set() } as unknown as Live;
  const controller = usePersonal(true, true, live, onReset);
  attention = controller.attention;
  return <PersonalPage {...pageProps(controller, live, sharedModel)} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  personal.mockImplementation(defaultPersonal);
  scheduled = defaultAutomations;
  window.localStorage.removeItem(PERSONAL_NAME_KEY);
  window.localStorage.removeItem(PERSONAL_MODEL_KEY);
  readSession.mockImplementation(async () => ({
    runs: [{ id: "r", status: "waiting_approval", allowedActions: ["approve", "reject"] }],
  }));
  currentSnapshot = baseSnapshot;
  savedPersonalization = { revision: 0, preferences: {} };
  notificationListeners.clear();
  window.eidosRuntime = {
    personal,
    cancelRun,
    automation,
    readPersonalization,
    savePersonalization,
    onStatus: () => vi.fn(),
    onNotification: (listener: (notification: { method: string; params: unknown }) => void) => {
      notificationListeners.add(listener);
      return () => notificationListeners.delete(listener);
    },
    listSkills: async () => ({ skills: [] }),
    listPlugins: async () => ({ plugins: [] }),
    listMcpServers: async () => ({ servers: [] }),
    listSessions: async () => ({ items: [] }),
    readSession,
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
  it.each([false, true])("retries a lost receipt with the original visible sequence unless edited (%s)", async (edit) => {
    currentSnapshot = { works: [], entries: [] };
    const { result } = renderHook(() => usePersonal(true, true));
    await waitFor(() => expect(result.current.drafts.ready).toBe(true));
    const write = (text: string) => act(() => result.current.drafts.update("personal", () => ({ text, references: [] })));
    const send = () => act(async () => { await result.current.send("model", undefined, async () => ({})); });
    write("初稿");
    personal.mockImplementationOnce(async () => {
      currentSnapshot = { works: [], entries: [{ id: "u", seq: 1, kind: "user", text: "初稿", state: "sent" }] };
      throw new Error("receipt lost");
    });
    await send();
    await waitFor(() => expect(result.current.snapshot.entries).toHaveLength(1));
    if (edit) write("改稿");
    await send();
    const requests = personal.mock.calls.filter(([method]) => method === "personal/send").map(([, params]) => params);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.visibleThroughSeq).toBe(0);
    expect(requests[0]?.operationId).toBeTruthy();
    if (edit) {
      expect(requests[1]?.operationId).not.toBe(requests[0]?.operationId);
      expect(requests[1]?.visibleThroughSeq).toBe(1);
    } else {
      expect(requests[1]).toEqual(requests[0]);
    }
  });

  it.each(["pending", "preparing", "replying"])("shows a separate assistant bubble below a %s message", async (state) => {
    currentSnapshot = {
      works: [], approvals: [],
      entries: [{
        id: "q", kind: "user", seq: 1, text: "你觉得日本好玩吗？", state,
        prompt: state === "preparing" ? "正在准备" : "",
      }],
    };
    render(<Harness pendingApprovals={[]} />);
    const row = (await screen.findByText("你觉得日本好玩吗？")).closest("[data-entry]")!;
    const dots = screen.getByRole("status", { name: "思考中" });
    expect(row).not.toContainElement(dots);
    const reply = row.closest("article")?.nextElementSibling;
    expect(reply).toHaveClass("personal-turn-group--agent");
    expect(reply?.querySelector(".personal-bubble--agent")).toContainElement(dots);
    expect(dots.querySelectorAll("i")).toHaveLength(3);
    expect(screen.queryByText(/正在判断|正在准备|正在回复|取消|改投/)).toBeNull();
  });

  it("keeps one thinking bubble at the end of a burst and brings it back after a streamed reply", async () => {
    const first = { id: "a", kind: "user", seq: 1, text: "你看着办", state: "pending" };
    const second = { id: "b", kind: "user", seq: 2, text: "帮我做一份旅游攻略", state: "pending" };
    currentSnapshot = { works: [], approvals: [], entries: [first, second] };
    const { container } = render(<Harness pendingApprovals={[]} />);
    const expectOneAtEnd = () => {
      const dots = screen.getByRole("status", { name: "思考中" });
      expect(container.querySelectorAll(".live-activity-triad")).toHaveLength(1);
      expect(container.querySelector(".personal-feed .personal-column")?.lastElementChild).toContainElement(dots);
    };
    await screen.findByText(second.text);
    expectOneAtEnd();
    currentSnapshot = { works: [], entries: [{ ...first, state: "replying", prompt: "好的" }, second] };
    fireEvent.focus(window);
    await screen.findByText("停止回复");
    expect(screen.queryByRole("status", { name: "思考中" })).toBeNull();

    const answered = { ...first, state: "answered" };
    const reply = { id: "c", kind: "reply", seq: 3, text: "好的，我来安排。" };
    currentSnapshot = { works: [], entries: [answered, second, reply] };
    fireEvent.focus(window);
    await screen.findByText(reply.text);
    expectOneAtEnd();

    currentSnapshot = { works: [], entries: [answered, { ...second, state: "canceled" }, reply] };
    fireEvent.focus(window);
    await screen.findByText("已停止");
    expect(screen.queryByRole("status", { name: "思考中" })).toBeNull();
  });

  it("shares the indicator across running tasks and pending messages and stops when only approval remains", async () => {
    const entries = [
      { id: "a", kind: "user", seq: 1, text: "旧请求", state: "failed" },
      { id: "b", kind: "user", seq: 2, text: "新请求", state: "preparing" },
    ];
    const running = { ...doneWork, status: "running", completed: false };
    currentSnapshot = { works: [running, { ...work, status: "queued" }], entries };
    const { container } = render(<Harness />);
    await screen.findByText("重试");
    expect(container.querySelectorAll(".live-activity-triad")).toHaveLength(1);
    const sent = { ...entries[1], state: "sent", workId: running.id, runId: running.runId };
    currentSnapshot = { works: [running], entries: [entries[0], sent] };
    fireEvent.focus(window);
    await screen.findByText("停止本轮");
    expect(screen.getByRole("status", { name: "思考中" })).toBeInTheDocument();
    currentSnapshot = { works: [doneWork, work], entries: [entries[0], sent] };
    fireEvent.focus(window);
    await screen.findByRole("button", { name: "批准" });
    expect(screen.queryByRole("status", { name: "思考中" })).toBeNull();
  });

  it("replaces the dots in the same assistant bubble when the first reply text arrives", async () => {
    const entry = { id: "q", kind: "user", seq: 1, text: "你觉得日本好玩吗？", attemptId: "t" };
    currentSnapshot = { works: [], approvals: [], entries: [{ ...entry, state: "pending" }] };
    render(<Harness pendingApprovals={[]} />);
    const bubble = (await screen.findByRole("status", { name: "思考中" })).closest(".personal-bubble--agent");
    currentSnapshot = { works: [], approvals: [], entries: [{ ...entry, state: "replying", prompt: "如果你喜欢" }] };
    fireEvent.focus(window);
    await waitFor(() => expect(bubble).toHaveTextContent("如果你喜欢"));
    expect(screen.queryByRole("status", { name: "思考中" })).toBeNull();
    expect(screen.getByRole("button", { name: "停止回复" })).toBeEnabled();
  });

  it("keeps an open clarification as plain conversation even with existing works", async () => {
    const text = "你想找哪种好玩的事？比如：电影或剧集、游戏、线上活动、周末去哪玩，或者别的内容？";
    currentSnapshot = {
      works: [doneWork], approvals: [],
      entries: [
        { id: "q", kind: "user", seq: 1, text: "我想看看有什么好玩的", state: "answered" },
        { id: "a", kind: "reply", seq: 2, text },
      ],
    };
    render(<Harness pendingApprovals={[]} />);
    expect((await screen.findByText(text)).closest(".personal-bubble")?.querySelector("button")).toBeNull();
    expect(screen.queryByText(/新活动|改投|重新交办|点选上方|取消/)).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "周末去哪玩" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(personal).toHaveBeenCalledWith(
      "personal/send", expect.objectContaining({ text: "周末去哪玩", intent: "auto" }),
    ));
  });

  it("sends only a model suggestion as a chat reply and preserves the draft", async () => {
    currentSnapshot = {
      works: [], approvals: [],
      entries: [{ id: "a", kind: "reply", seq: 1, text: "下一步呢？", suggestions: ["继续生成", "先调整风格"] }],
    };
    render(<Harness pendingApprovals={[]} />);
    const option = await screen.findByRole("button", { name: "先调整风格" });
    expect(screen.getByRole("button", { name: "继续生成" })).toBeEnabled();
    expect(screen.queryByText(/点选上方|取消|新活动/)).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "另一份草稿" } });
    fireEvent.click(option);
    await waitFor(() => expect(personal).toHaveBeenCalledWith(
      "personal/send", expect.objectContaining({
        text: "先调整风格", intent: "auto", replyToEntryId: "a", referenceIds: [], approvalMode: "auto_review",
      }),
    ));
    expect(input).toHaveValue("另一份草稿");
    expect(approve).not.toHaveBeenCalled();
    expect(personal).not.toHaveBeenCalledWith("personal/resolve", expect.anything());
  });

  it("keeps an earlier result actionable across an aside and shows the persisted selection", async () => {
    const question = { id: "a", revision: 3, text: "想走哪条？", closed: false,
      options: [{ id: "c", label: "经典线" }, { id: "s", label: "慢旅行" }] };
    const result = { id: "a", seq: 4, kind: "result", text: "先看这些路线。", question, workId: "w2", runId: "r2" };
    const aside = { id: "b", seq: 5, kind: "reply", text: "这是另一个问题。" };
    currentSnapshot = { works: [doneWork], entries: [result, aside] };
    render(<Harness pendingApprovals={[]} />);
    const button = await screen.findByRole("button", { name: "经典线" });
    expect(screen.getByText(question.text)).toBeVisible();
    fireEvent.click(button);
    await waitFor(() => expect(personal).toHaveBeenCalledWith("personal/send", expect.objectContaining({
      text: "经典线", visibleThroughSeq: 5, replyToEntryId: "a", questionId: "a", expectedQuestionRevision: 3,
      optionId: "c", referenceIds: [], approvalMode: "auto_review",
    })));
    currentSnapshot = { works: [doneWork], entries: [
      { ...result, question: { ...question, revision: 4, selectedId: "c", closed: true } }, aside,
      { id: "u", seq: 6, kind: "user", text: "经典线", state: "pending" },
    ] };
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByRole("button", { name: "经典线" })).toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByRole("button", { name: "慢旅行" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "经典线" })).toBeDisabled();
    expect(screen.getAllByText("经典线")).toHaveLength(2);
    expect(screen.getAllByRole("status", { name: "思考中" })).toHaveLength(1);
  });

  it("keeps execution confirmation without the routing menu or footer", async () => {
    currentSnapshot = {
      works: [doneWork], approvals: [],
      entries: [{
        id: "q", kind: "user", seq: 1, text: "继续", state: "choice", revision: 2, prompt: "确认发送？",
        choices: [{ id: "confirm:w2", label: "确认发送", workId: "w2" }],
      }],
    };
    render(<Harness pendingApprovals={[]} />);
    const confirm = await screen.findByRole("button", { name: "确认发送" });
    expect(screen.queryByText(/点选上方|取消|改投/)).toBeNull();
    fireEvent.click(confirm);
    expect(personal).toHaveBeenCalledWith(
      "personal/resolve", expect.objectContaining({ messageId: "q", expectedRevision: 2, choiceId: "confirm:w2" }),
    );
  });

  it("keeps automatic review in the background without an approval mode picker", async () => {
    currentSnapshot = { ...baseSnapshot, works: [{ ...work, approvalMode: "auto_review" }] };
    render(<Harness pendingApprovals={[]} />);
    expect(await screen.findByRole("status", { name: "思考中" })).toBeInTheDocument();
    expect(screen.queryByText(/替我审批|请求审批|完全访问|当前状态为/)).toBeNull();
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  });

  it("offers project selection without a manual session route in the add menu", async () => {
    currentSnapshot = { works: [], entries: [], approvals: [] };
    render(<Harness pendingApprovals={[]} />);
    const add = await screen.findByRole("button", { name: "添加引用" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    expect(await screen.findByRole("button", { name: "选择项目" })).toBeEnabled();
    expect(screen.queryByText(/新活动|改投|重新交办/)).toBeNull();
  });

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

  describe("opening a delivered file", () => {
    const deliver = (path: string, title: string) => {
      const file = { path, title, executionRoot: "/repo", version: "v1", sizeBytes: 240, itemId: "i", runId: "r2" };
      currentSnapshot = {
        works: [{ ...doneWork, files: [file] }], approvals: [],
        entries: [{ id: "e", seq: 1, kind: "result", text: "写好了。", workId: doneWork.id, runId: "r2", files: [file] }],
      };
    };
    const showInFolder = vi.fn(async () => undefined);
    const read = (result: Record<string, unknown>) => {
      const readFile = vi.fn(async (_session: string, path: string) => ({ path, sizeBytes: 240, truncated: false, ...result }));
      Object.assign(window.eidosRuntime, { readWorkspaceFilePreview: readFile, showItemInFolder: showInFolder });
      return readFile;
    };

    it("shows a file Eidos cannot preview in Finder instead of opening anything", async () => {
      deliver("预算.xlsx", "预算");
      read({ kind: "unavailable", reason: "unsupported" });
      render(<Harness pendingApprovals={[]} />);
      fireEvent.click(await screen.findByRole("button", { name: /预算/ }));
      await waitFor(() => expect(showInFolder).toHaveBeenCalledWith("/repo/预算.xlsx"));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(openSession).not.toHaveBeenCalled();
    });

    it("says so in the chat when the file is gone", async () => {
      deliver("攻略.md", "攻略");
      read({ kind: "markdown", content: "# 攻略" });
      render(<Harness pendingApprovals={[]} />);
      const card = await screen.findByRole("button", { name: /攻略/ });
      Object.assign(window.eidosRuntime, { readWorkspaceFilePreview: vi.fn(async () => { throw new Error("missing"); }) });
      fireEvent.click(card);
      expect(await screen.findByText("这个文件打不开，可能已被移动或删除。")).toBeVisible();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(openSession).not.toHaveBeenCalled();
    });

    it("opens from the results list, follows a link to another file and comes back", async () => {
      deliver("攻略.md", "攻略");
      const readFile = read({ kind: "markdown", content: "# 总览\n\n见 [预算](预算.md)" });
      render(<Harness pendingApprovals={[]} />);
      fireEvent.click(await screen.findByRole("button", { name: /^活动/ }));
      fireEvent.click(await screen.findByRole("tab", { name: /成果/ }));
      const list = await screen.findByRole("tabpanel", { name: "成果" });
      fireEvent.click(within(list).getByRole("button", { name: /攻略/ }));
      const preview = await screen.findByRole("dialog", { name: "预览 攻略" });
      readFile.mockImplementation(async (_session, path) => (
        { path, sizeBytes: 10, truncated: false, kind: "markdown", content: "# 预算明细" }));
      fireEvent.click(within(preview).getByRole("link", { name: "预算" }));
      expect(await within(preview).findByRole("heading", { name: "预算明细" })).toBeVisible();
      fireEvent.click(within(preview).getByRole("button", { name: revealFileLabel }));
      expect(showInFolder).toHaveBeenLastCalledWith("/repo/预算.md");
      fireEvent.click(within(preview).getByRole("button", { name: "返回" }));
      expect(await within(preview).findByRole("heading", { name: "总览" })).toBeVisible();
      // Escape closes only the preview, not the list behind it.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("tabpanel", { name: "成果" })).toBeVisible();
      expect(openSession).not.toHaveBeenCalled();
    });

    it("runs an HTML file in an isolated page and closes that page with the preview", async () => {
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
      deliver("攻略.html", "手机版攻略");
      read({ kind: "html", content: "<h1>攻略</h1>" });
      const openBrowser = vi.fn(async (..._args: string[]) => ({ url: "eidos-preview://page", title: "", loading: false, canGoBack: false, canGoForward: false }));
      const closeBrowser = vi.fn(async (..._args: string[]) => undefined);
      const setBrowserBounds = vi.fn(async () => undefined);
      Object.assign(window.eidosRuntime, { openBrowser, closeBrowser, setBrowserBounds, onBrowserState: () => () => {} });
      render(<Harness pendingApprovals={[]} />);
      fireEvent.click(await screen.findByRole("button", { name: /手机版攻略/ }));
      await screen.findByRole("dialog", { name: "预览 手机版攻略" });
      await waitFor(() => expect(setBrowserBounds).toHaveBeenCalled());
      const [session, page, url, root] = openBrowser.mock.calls[0]!;
      expect([session, url, root]).toEqual([doneWork.sessionId, "eidos-preview://cover.png", "/repo"]);
      fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
      expect(closeBrowser).toHaveBeenCalledWith(session, page);
      expect(screen.queryByRole("dialog")).toBeNull();
      vi.unstubAllGlobals();
    });
  });

  describe("opening a web link in a reply", () => {
    type PageState = { url: string; title: string; error?: string };
    const mockBrowser = () => {
      const listeners = new Set<(event: { browserId: string; state: PageState }) => void>();
      const opened = Promise.withResolvers<PageState>();
      const api = {
        openBrowser: vi.fn((..._args: unknown[]) => opened.promise),
        closeBrowser: vi.fn(async (..._args: unknown[]) => undefined),
        setBrowserBounds: vi.fn(async (..._args: unknown[]) => undefined),
        onBrowserState: (listener: (event: { browserId: string; state: PageState }) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      Object.assign(window.eidosRuntime, api);
      const emit = (state: PageState) => act(() => {
        const browserId = String(api.openBrowser.mock.calls[0]![1]);
        listeners.forEach((listener) => listener({ browserId, state }));
      });
      return { ...api, emit, finish: (state: PageState) => act(async () => opened.resolve(state)), listeners };
    };
    beforeEach(() => {
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
      // A chat answer belongs to no work, so there is no Session to open the page in.
      currentSnapshot = { works: [], approvals: [], entries: [{
        id: "e", seq: 1, kind: "reply", text: "见 [官方雪祭信息](https://example.com/snow) 和 [清单](/repo/清单.md)。", files: [],
      }] };
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it("shows the page over the chat as soon as it has content, and follows where it goes", async () => {
      const browser = mockBrowser();
      render(<Harness pendingApprovals={[]} />);
      fireEvent.click(await screen.findByRole("link", { name: "官方雪祭信息" }));
      const preview = await screen.findByRole("dialog", { name: "预览 https://example.com/snow" });
      const [owner, page, url, root] = browser.openBrowser.mock.calls[0]!;
      expect([url, root]).toEqual(["https://example.com/snow", undefined]);
      expect(String(owner)).toMatch(/^draft-/);
      expect(within(preview).getByText("正在打开网页…")).toBeVisible();
      browser.emit({ url: "https://example.com/snow", title: "" });
      expect(browser.setBrowserBounds).not.toHaveBeenCalled();
      browser.emit({ url: "https://example.com/zh/snow", title: "雪祭" });
      expect(browser.setBrowserBounds).toHaveBeenLastCalledWith(owner, page, expect.objectContaining({ width: expect.any(Number) }));
      expect(within(preview).queryByText("正在打开网页…")).toBeNull();
      expect(within(preview).getByText("https://example.com/zh/snow")).toBeVisible();
      fireEvent.click(within(preview).getByRole("button", { name: "关闭预览" }));
      expect(browser.closeBrowser).toHaveBeenCalledWith(owner, page);
      expect(browser.listeners.size).toBe(0);
      expect(openSession).not.toHaveBeenCalled();
    });

    it("says when the page does not load instead of leaving a blank window", async () => {
      const browser = mockBrowser();
      render(<Harness pendingApprovals={[]} />);
      fireEvent.click(await screen.findByRole("link", { name: "官方雪祭信息" }));
      await browser.finish({ url: "https://example.com/snow", title: "", error: "页面未能加载，请确认地址和开发服务状态。" });
      expect(await screen.findByText("网页打不开，请检查网络后重试。")).toBeVisible();
      expect(browser.setBrowserBounds).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), null);
    });

    it("leaves file links as plain text, because a chat has no folder to resolve them in", async () => {
      render(<Harness pendingApprovals={[]} />);
      expect(await screen.findByText("清单")).toBeVisible();
      expect(screen.queryByRole("link", { name: "清单" })).toBeNull();
    });
  });

  it("expands the activity drawer from the unified capsule, opens the actual Session and closes with Escape", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    fireEvent.click(await screen.findByRole("button", { name: /第一轮检查 已完成/ }));
    expect(await screen.findByText("旧要求")).toBeVisible();
    expect(personal).toHaveBeenCalledWith("personal/readActivity", { activityId: "old" });
    expect(openSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("返回活动"));
    fireEvent.click(await screen.findByRole("button", { name: /构建检查 需要审批/ }));
    expect(await screen.findByText("本轮要求")).toBeVisible();
    expect(screen.queryByText("旧要求")).toBeNull();
    fireEvent.click(screen.getByText("查看完整会话"));
    expect(openSession).toHaveBeenCalledWith("s");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("活动列表")).toBeNull();
  });

  it("keeps a single activity button in the top-right header, hides floating header while drawer is open, and opens approvals inside the drawer", async () => {
    const { container } = render(<Harness />);
    const activityButton = await screen.findByRole("button", { name: "活动 · 1" });
    const companionButton = screen.getByRole("button", { name: /打开资料与活动/ });
    expect(screen.queryByRole("button", { name: /^审批( · \d+)?$/ })).toBeNull();
    expect(activityButton.closest(".personal-header-right")?.querySelectorAll("button")).toHaveLength(1);

    fireEvent.click(activityButton);
    expect(container.querySelector(".personal-page")).toHaveClass("is-drawer-open");
    expect(companionButton).toHaveAttribute("aria-hidden", "true");
    expect(activityButton.closest(".personal-header-right")).toHaveAttribute("aria-hidden", "true");

    fireEvent.click(screen.getByRole("tab", { name: /审批/ }));
    expect(screen.getByText("待你批准")).toBeInTheDocument();
    expect(screen.getByText("批准记录")).toBeInTheDocument();
    expect(screen.getByText("执行构建验证")).toBeInTheDocument();
    expect(screen.getByText("已允许")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "收起活动" }));
    expect(screen.queryByLabelText("活动列表")).toBeNull();
    expect(container.querySelector(".personal-page")).not.toHaveClass("is-drawer-open");
    expect(companionButton).not.toHaveAttribute("aria-hidden");
    expect(activityButton.closest(".personal-header-right")).not.toHaveAttribute("aria-hidden");
  });

  it("filters activities and loads scheduled automations when toggled", async () => {
    currentSnapshot = { ...baseSnapshot, works: [work, doneWork] };
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    fireEvent.click(screen.getByRole("button", { name: "筛选活动" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "已完成" }));
    expect(screen.queryByRole("button", { name: /构建检查 需要审批/ })).toBeNull();
    expect(await screen.findByRole("button", { name: /竞品调研 已完成/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "筛选活动" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "显示已安排的活动" }));
    await waitFor(() => expect(automation).toHaveBeenCalled());
    const scheduledBtn = await screen.findByText("每日构建巡检");
    fireEvent.click(scheduledBtn);
    expect(openAutomation).toHaveBeenCalledWith("auto-1");
  });

  it("lists the assistant's own upcoming reminders and opens the memory page", async () => {
    const nine = new Date();
    nine.setDate(nine.getDate() + 1);
    nine.setHours(9, 0, 0, 0);
    scheduled = [...defaultAutomations, {
      id: "rem-1", revision: 1, name: "交房租", status: "ACTIVE", kind: "at",
      schedule: { runAt: nine.toISOString() }, target: { kind: "new_session" },
      model: { modelId: "deepseek-flash" }, approvalMode: "auto_review",
      nextRunAt: nine.toISOString(), delivery: "message",
    }];
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    const group = await screen.findByRole("region", { name: "即将进行" });
    expect(within(group).getByText("交房租")).toBeInTheDocument();
    expect(within(group).getByText("明天 9:00")).toBeInTheDocument();
    // A task scheduled outside the assistant is not listed here.
    expect(within(group).queryByText("每日构建巡检")).toBeNull();
    fireEvent.click(within(group).getByText("交房租"));
    expect(openAutomation).toHaveBeenCalledWith("rem-1");
    fireEvent.click(screen.getByRole("button", { name: "记忆" }));
    expect(openSettings).toHaveBeenCalledWith("memory");
  });

  it("lists a new reminder behind a full page of older ones, also when the chat window stays the same size", async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const task = (id: string, name: string, delivery?: string) => ({
      ...defaultAutomations[0], id, name, ...(delivery ? { delivery, nextRunAt: at } : { nextRunAt: undefined }),
    });
    const older = Array.from({ length: 40 }, (_, index) => task(`old-${index}`, `旧任务 ${index}`));
    scheduled = older;
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    await waitFor(() => expect(automation).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region", { name: "即将进行" })).toBeNull();

    scheduled = [...older, task("rem-1", "交房租", "message")];
    const [first, second] = baseSnapshot.entries;
    currentSnapshot = { ...baseSnapshot, entries: [second, { ...first, id: "next", seq: 3 }] };
    fireEvent.focus(window);
    expect(within(await screen.findByRole("region", { name: "即将进行" })).getByText("交房租")).toBeInTheDocument();

    scheduled = [...older, task("rem-1", "交房租和水电费", "message")];
    act(() => {
      for (const listener of notificationListeners) listener({ method: "automation/changed", params: { id: "rem-1" } });
    });
    expect(await screen.findByText("交房租和水电费")).toBeInTheDocument();
  });

  it("shows everything a command approval grants, in the chat and in the drawer", async () => {
    const command = {
      ...request, kind: "command_execution", summary: "Run shell command with expanded sandbox permissions",
      command: "curl example.com -o ~/notes/a.txt", cwd: ".", timeoutSeconds: 30, executionMode: "expanded_sandbox",
      networkEnabled: true, additionalReadAccess: ["/Users/me/docs"], additionalWriteAccess: ["/Users/me/notes"],
      reason: "下载并保存资料", escalationReason: "默认沙盒不能联网", grantScope: "run",
      reviewFallback: "自动审核没有完成。",
    };
    render(<Harness pendingApprovals={[command]} />);
    await screen.findByRole("button", { name: "批准" });
    const facts = ["允许访问网络，不限域名", "读取 /Users/me/docs（子目录范围未记录）", "写入 /Users/me/notes（子目录范围未记录）",
      "下载并保存资料", "默认沙盒不能联网", "当前任务内后续命令沿用这些权限", "自动审核没有完成。 可在此手动决定。"];
    const chat = within(screen.getByRole("region", { name: "待审批 · 构建检查" }));
    for (const fact of facts) expect(chat.getByText(fact)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "活动 · 1" }));
    fireEvent.click(screen.getByRole("tab", { name: /审批/ }));
    const drawer = within(screen.getByRole("region", { name: "待你批准" }));
    for (const fact of facts) expect(drawer.getByText(fact)).toBeInTheDocument();
  });

  it("shows a helper's request with the work that started it", async () => {
    const helperRequest = { ...request, id: "helper-request", sessionId: "helper-session", runId: "helper-run" };
    const waitingWork = { ...work, status: "waiting_agents", approvalMode: "auto_review" };
    currentSnapshot = { ...baseSnapshot, works: [waitingWork], approvals: [] };
    readSession.mockImplementation(async (sessionId: string) => ({
      runs: sessionId === "helper-session"
        ? [{ id: "helper-run", status: "waiting_approval", allowedActions: ["approve", "reject"] }] : [],
    }));
    const { rerender } = render(<Harness pendingApprovals={[]} />);
    await screen.findByText("检查构建");
    expect(attention).toBe(0);
    // Runtime links the request to the work. The page reads that link when the request arrives.
    currentSnapshot = {
      ...baseSnapshot, works: [waitingWork],
      approvals: [{ ...baseSnapshot.approvals[0], id: "helper-request", workId: "w", runId: "helper-run", status: "pending" }],
    };
    rerender(<Harness pendingApprovals={[helperRequest]} />);
    fireEvent.click(await screen.findByRole("button", { name: "批准" }));
    expect(approve).toHaveBeenCalledWith(helperRequest);
    expect(attention).toBe(1);
    expect(screen.queryByRole("status", { name: "思考中" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "活动 · 1" }));
    expect(screen.getByRole("tab", { name: /审批/ })).toHaveTextContent("1");
  });

  it("does not count a work the automatic reviewer is deciding", async () => {
    currentSnapshot = { ...baseSnapshot, works: [{ ...work, approvalMode: "auto_review" }] };
    render(<Harness pendingApprovals={[]} />);
    expect(await screen.findByRole("status", { name: "思考中" })).toBeInTheDocument();
    expect(attention).toBe(0);
    expect(screen.getByRole("button", { name: "活动" })).toBeInTheDocument();
  });

  it("does not refuse when Enter picks an input method candidate", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByText("附带原因"));
    const reason = screen.getByRole("textbox", { name: "拒绝原因（可选）" });
    fireEvent.change(reason, { target: { value: "先别写" } });
    fireEvent.keyDown(reason, { key: "Enter", isComposing: true });
    expect(reject).not.toHaveBeenCalled();
    fireEvent.keyDown(reason, { key: "Enter" });
    expect(reject).toHaveBeenCalledWith(request, "先别写");
  });

  it("keeps the assistant's own model while other sessions change the shared one", async () => {
    currentSnapshot = { works: [], entries: [], approvals: [] };
    const { rerender } = render(<Harness pendingApprovals={[]} />);
    const say = async (text: string) => {
      const editor = await screen.findByRole("textbox");
      await waitFor(() => expect(editor).toBeEnabled());
      fireEvent.change(editor, { target: { value: text } });
      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(() => expect(personal).toHaveBeenCalledWith("personal/send", expect.objectContaining({ text })));
      return (personal.mock.calls.findLast(([method]) => method === "personal/send")?.[1] as { modelId?: string }).modelId;
    };
    expect(await say("你好")).toBe("deepseek-flash");
    rerender(<Harness pendingApprovals={[]} sharedModel="deepseek-pro" />);
    expect(await say("接着说")).toBe("deepseek-flash");
  });

  it("keeps a streamed reply complete when the page reopens with earlier messages loaded", async () => {
    let written = "";
    const releases: (() => void)[] = [];
    let hold = false;
    personal.mockImplementation(async (method: string, params?: { before?: number }) => {
      if (method !== "personal/read") return { id: "w" };
      if (!params?.before) {
        const reply = { id: "q", kind: "user", seq: 9, text: "讲讲京都", state: "replying", attemptId: "t", prompt: written };
        return { works: [], approvals: [], entries: [reply], before: 9 };
      }
      if (hold) await new Promise<void>((resolve) => { releases.push(resolve); });
      return { works: [], entries: [{ id: "p", kind: "reply", seq: 1, text: "更早的回复" }] };
    });
    const write = (text: string) => act(() => {
      const params = { messageId: "q", attemptId: "t", offset: written.length, text };
      written += text;
      for (const listener of notificationListeners) listener({ method: "personal/replyDelta", params });
    });
    const { result, rerender } = renderHook(({ open }) => usePersonal(true, open), { initialProps: { open: true } });
    await waitFor(() => expect(result.current.snapshot.entries).toHaveLength(1));
    await act(async () => { await result.current.loadMore(); });
    rerender({ open: false });
    write("京都有");
    hold = true;
    rerender({ open: true });
    // Each read has the newest page and still waits for the earlier one when more text comes.
    await waitFor(() => expect(releases).toHaveLength(1));
    write("很多");
    await act(async () => { releases[0]!(); });
    await waitFor(() => expect(releases).toHaveLength(2));
    write("寺庙");
    await act(async () => { releases[1]!(); });
    await waitFor(() => expect(result.current.snapshot.entries.at(-1)?.prompt).toBe("京都有很多寺庙"));
  });

  it("does not call an old message new when the page is opened again", async () => {
    const { result } = renderHook(() => usePersonal(true, true));
    await waitFor(() => expect(result.current.snapshot.entries).toHaveLength(2));
    result.current.scroll.current = 120; // The user had scrolled up before leaving.
    function Reopened() {
      return <PersonalPage {...pageProps(result.current)} />;
    }
    const { rerender } = render(<Reopened />);
    await screen.findByText("检查构建");
    expect(screen.queryByText("新消息")).toBeNull();
    currentSnapshot = {
      ...baseSnapshot,
      entries: [...baseSnapshot.entries, { id: "n", seq: 3, kind: "reply", text: "查完了", createdAt: 3 }],
    };
    fireEvent.focus(window);
    await waitFor(() => expect(result.current.snapshot.entries).toHaveLength(3));
    rerender(<Reopened />);
    expect(await screen.findByText("新消息")).toBeInTheDocument();
  });

  it("supports first-entry conversational naming and updates header without blocking chat", async () => {
    currentSnapshot = { works: [], entries: [], approvals: [] };
    render(<Harness pendingApprovals={[]} />);
    const presets = await screen.findAllByRole("button", { name: /叫你「/ });
    expect(presets.map((button) => button.textContent)).toEqual([
      expect.stringContaining("叫你「小耀」"),
      expect.stringContaining("叫你「小逗」"),
      expect.stringContaining("叫你「Eido」"),
    ]);
    expect(screen.queryByRole("button", { name: /阿栈/ })).not.toBeInTheDocument();

    const slip = screen.getByRole("button", { name: /叫你「Eido」/ });
    fireEvent.click(slip);
    await waitFor(() => expect(savedPersonalization.preferences.assistantName).toBe("Eido"));
    const companionBtn = screen.getByRole("button", { name: /Eido · 打开资料与活动/ });
    expect(companionBtn).toBeInTheDocument();
    expect(companionBtn.querySelector(".personal-orb")?.getAttribute("data-mood")).toBe("idle");
    expect(companionBtn.querySelector(".personal-eido-svg")).toBeInTheDocument();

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
    const preview = await screen.findByRole("dialog", { name: "预览 调研报告" });
    expect(within(preview).getByRole("heading", { name: "调研结论" })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openSession).not.toHaveBeenCalled();

    const imgBtn = await screen.findByRole("button", { name: "查看图片 封面预览" });
    await waitFor(() => expect(imgBtn.querySelector("img")).not.toBeNull());
    fireEvent.click(imgBtn);
    expect(screen.getByRole("dialog", { name: "封面预览 图片预览" })).toBeInTheDocument();
  });

  it("resets personal agent data and clears saved assistant name after confirmation", async () => {
    setRuntimeName("小耀");
    currentSnapshot = {
      works: [doneWork],
      approvals: [],
      entries: [
        { id: "u1", seq: 1, kind: "user", text: "旧消息", state: "sent", workId: "w2", runId: "r2", createdAt: 1 },
      ],
    };
    const onReset = vi.fn();
    render(<Harness pendingApprovals={[]} onReset={onReset} />);
    fireEvent.click(await screen.findByRole("button", { name: "活动" }));
    fireEvent.click(screen.getByRole("button", { name: "清空记录并重置" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("已设好的提醒和记忆会保留");
    fireEvent.click(screen.getByRole("button", { name: "清空并重置" }));

    await waitFor(() =>
      expect(personal).toHaveBeenCalledWith("personal/reset", expect.objectContaining({ operationId: expect.any(String) })),
    );
    expect(screen.queryByLabelText("活动列表")).toBeNull();
    expect(await screen.findByRole("button", { name: /叫你「小耀」/ })).toBeInTheDocument();
    // The shell drops these sessions, or they would appear in the sidebar as ordinary ones.
    expect(onReset).toHaveBeenCalledWith(["s2"]);
  });

  it("blocks reset inside confirm dialog while a work is active", async () => {
    setRuntimeName("小耀");
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "活动 · 1" }));
    fireEvent.click(screen.getByRole("button", { name: "清空记录并重置" }));
    expect(screen.getByText(/当前有进行中或待处理的活动/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空并重置" }));
    expect(personal).not.toHaveBeenCalledWith("personal/reset", expect.anything());
    expect(savedPersonalization.preferences.assistantName).toBe("小耀");
    expect(savePersonalization).not.toHaveBeenCalled();
  });

  it("moves a name saved by an older build into Runtime once", async () => {
    window.localStorage.setItem(PERSONAL_NAME_KEY, "小耀");
    savedPersonalization = { revision: 3, preferences: { tone: "direct" } };
    currentSnapshot = { works: [], entries: [], approvals: [] };
    render(<Harness pendingApprovals={[]} />);
    expect(await screen.findByRole("button", { name: /小耀 · 打开资料与活动/ })).toBeInTheDocument();
    expect(savePersonalization).toHaveBeenCalledWith({
      expectedRevision: 3,
      preferences: { tone: "direct", assistantName: "小耀" },
    });
    expect(window.localStorage.getItem(PERSONAL_NAME_KEY)).toBeNull();
    expect(screen.queryByRole("button", { name: /叫你「/ })).toBeNull();
  });

  it("shows a name the assistant saved from chat without a reload", async () => {
    setRuntimeName("小耀");
    currentSnapshot = { works: [], entries: [], approvals: [] };
    render(<Harness pendingApprovals={[]} />);
    expect(await screen.findByRole("button", { name: /小耀 · 打开资料与活动/ })).toBeInTheDocument();
    setRuntimeName("阿福");
    act(() => {
      for (const listener of notificationListeners) listener({ method: "personalization/changed", params: {} });
    });
    expect(await screen.findByRole("button", { name: /阿福 · 打开资料与活动/ })).toBeInTheDocument();
    expect(savePersonalization).not.toHaveBeenCalled();
  });

  it("renders a sized close icon and keeps the drawer Eido avatar interactive", async () => {
    currentSnapshot = { works: [doneWork], approvals: [], entries: [] };
    render(<Harness pendingApprovals={[]} />);
    fireEvent.click(await screen.findByRole("button", { name: "活动" }));

    const closeBtn = screen.getByRole("button", { name: "收起活动" });
    const closeSvg = closeBtn.querySelector("svg");
    expect(closeSvg).toHaveAttribute("width", "16");
    expect(closeSvg).toHaveAttribute("height", "16");

    const avatar = screen.getByRole("button", { name: "轻戳互动" });
    expect(avatar).toHaveAttribute("data-mood", "idle");
    fireEvent.click(avatar);
    expect(avatar).toHaveClass("is-poked");
    expect(avatar).toHaveAttribute("data-mood", "success");
  });
});
