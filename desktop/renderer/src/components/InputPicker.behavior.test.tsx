import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InputContextProvider } from "./InputContext.js";
import { InputPicker } from "./InputPicker.js";
import { SLASH_COMMANDS } from "./slash-commands.js";
import type { EidosRuntimeAPI } from "../contracts.js";
import type { InputReference } from "../../../shared/input-context.js";

const reference: InputReference = {
  id: "a".repeat(64),
  kind: "file",
  label: "notes.txt",
  source: "/workspace/notes.txt",
  sha256: "b".repeat(64),
  status: "content",
  size: 12,
};

const runtimeDescriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");

describe("InputPicker behavior", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    if (runtimeDescriptor) Object.defineProperty(window, "eidosRuntime", runtimeDescriptor);
    else delete (window as Partial<Window>).eidosRuntime;
  });

  function setupRuntime(overrides: Record<string, unknown> = {}) {
    const api = {
      listSkills: vi.fn().mockResolvedValue({ skills: [] }),
      listPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
      listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
      listSessions: vi.fn().mockResolvedValue({ items: [] }),
      listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: ".", entries: [], truncated: false }),
      pickInputPaths: vi.fn().mockResolvedValue([]),
      prepareInput: vi.fn().mockResolvedValue(reference),
      onInputQuote: vi.fn().mockReturnValue(vi.fn()),
      ...overrides,
    } as unknown as EidosRuntimeAPI;
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      writable: true,
      value: api,
    });
    return api;
  }

  const pickerProps = {
    query: "",
    inline: false,
    onQuery: vi.fn(),
    onChoose: vi.fn(),
    onClose: vi.fn(),
    onCommand: vi.fn(),
  };

  it("shows commands and skills in commands mode, without /skills, and dispatches selection", async () => {
    setupRuntime({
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
    });
    const onCommand = vi.fn();
    const onChoose = vi.fn();

    render(<InputPicker {...pickerProps} mode="commands" onCommand={onCommand} onChoose={onChoose} />);

    const planOption = await screen.findByRole("option", { name: /\/plan/ });
    expect(screen.queryByRole("option", { name: /\/skills/ })).not.toBeInTheDocument();

    expect(await screen.findByText("技能")).toBeInTheDocument();
    const skillOption = screen.getByRole("option", { name: /plugin-creator/ });

    fireEvent.click(planOption);
    expect(onCommand).toHaveBeenCalledWith("plan");

    fireEvent.click(skillOption);
    expect(onChoose).toHaveBeenCalledWith({ kind: "skill", source: "system:plugin-creator" });
  });

  it("prepares a file or folder selected by the quick action, adds it to the current draft, and closes the picker", async () => {
    const api = setupRuntime({
      pickInputPaths: vi.fn()
        .mockResolvedValueOnce(["/workspace/notes.txt"])
        .mockResolvedValueOnce(["/workspace/docs"]),
    });
    const onAdd = vi.fn();
    const onClose = vi.fn();

    render(
      <InputContextProvider
        sessionId="session-1"
        workspaceRoot="/workspace"
        ready
        onAdd={onAdd}
        onSettings={vi.fn()}
      >
        <InputPicker {...pickerProps} onClose={onClose} mode="all" />
      </InputContextProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "添加文件" }));

    await waitFor(() => expect(onAdd).toHaveBeenCalledWith("session-1", reference));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.prepareInput).toHaveBeenCalledWith({
      kind: "file",
      source: "/workspace/notes.txt",
      sessionId: "session-1",
    });

    fireEvent.click(screen.getByRole("button", { name: "添加文件夹" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(api.pickInputPaths).toHaveBeenCalledWith(true);
  });

  it("lists the current project's skills, and a draft's through its project", async () => {
    const api = setupRuntime({
      listSkills: vi.fn().mockResolvedValue({
        skills: [{
          qualifiedId: "project:deploy",
          name: "deploy",
          description: "Deploy",
          sourceKind: "project",
          pluginId: "eidos-project",
          available: true,
          enabled: true,
        }],
      }),
    });
    const picker = (sessionId: string) => (
      <InputContextProvider sessionId={sessionId} workspaceRoot="/workspace" projectId="project-1" ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <InputPicker {...pickerProps} mode="all" />
      </InputContextProvider>
    );

    const view = render(picker("session-1"));

    expect(await screen.findByRole("option", { name: /deploy.*skill · 项目/ })).toBeInTheDocument();
    expect(api.listSkills).toHaveBeenLastCalledWith({ sessionId: "session-1" });

    view.rerender(picker("draft-1"));
    await waitFor(() => expect(api.listSkills).toHaveBeenLastCalledWith({ projectId: "project-1" }));
  });

  it("asks for global skills without a scope when a draft has no project", async () => {
    const api = setupRuntime({
      listSkills: vi.fn().mockResolvedValue({
        skills: [{
          qualifiedId: "user:notes",
          name: "notes",
          description: "Notes",
          sourceKind: "user",
          pluginId: "",
          available: true,
          enabled: true,
        }],
      }),
    });

    render(
      <InputContextProvider sessionId="draft-1" workspaceRoot={undefined} ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <InputPicker {...pickerProps} mode="all" />
      </InputContextProvider>,
    );

    expect(await screen.findByRole("option", { name: /notes.*skill/ })).toBeInTheDocument();
    expect(api.listSkills).toHaveBeenLastCalledWith(undefined);
  });

  it("hides unavailable skill, plugin, mcp, and agent candidates", async () => {
    setupRuntime({
      listSkills: vi.fn().mockResolvedValue({
        skills: [
          {
            qualifiedId: "user:disabled",
            name: "Disabled Skill",
            description: "Unavailable",
            sourceKind: "user",
            pluginId: "",
            available: false,
            enabled: true,
          },
          {
            qualifiedId: "user:ready",
            name: "Ready Skill",
            description: "Available",
            sourceKind: "user",
            pluginId: "",
            available: true,
            enabled: true,
          },
        ],
      }),
      listPlugins: vi.fn().mockResolvedValue({
        plugins: [
          { id: "plugin-off", name: "Disabled Plugin", enabled: false, status: "installed" },
          { id: "plugin-on", name: "Active Plugin", enabled: true, status: "installed" },
        ],
      }),
      listMcpServers: vi.fn().mockResolvedValue({
        servers: [
          { pluginId: "p1", serverId: "mcp-off", available: false, consented: true },
          { pluginId: "p1", serverId: "mcp-on", available: true, consented: true },
        ],
      }),
      listAgentTypes: vi.fn().mockResolvedValue({
        agents: [
          {
            name: "missing-model", description: "调查", source: "/data/agents/missing.toml",
            baseRole: "explorer", enabled: true, available: false, reason: "模型尚未配置。",
          },
          {
            name: "ready-agent", description: "实现", source: "/data/agents/ready.toml",
            baseRole: "worker", enabled: true, available: true,
          },
        ],
      }),
    });

    render(<InputPicker {...pickerProps} mode="all" />);

    expect(await screen.findByRole("option", { name: /Ready Skill/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Active Plugin/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /mcp-on/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /ready-agent/ })).toBeInTheDocument();

    expect(screen.queryByRole("option", { name: /Disabled Skill/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Disabled Plugin/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /mcp-off/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /missing-model/ })).not.toBeInTheDocument();
  });

  it("enables both mode entries and closes after choosing Plan or Goal", async () => {
    setupRuntime();
    const onSelectPlanMode = vi.fn();
    const onSelectGoalMode = vi.fn();
    const onClose = vi.fn();

    render(
      <InputPicker
        {...pickerProps}
        mode="all"
        onSelectPlanMode={onSelectPlanMode}
        onSelectGoalMode={onSelectGoalMode}
        onClose={onClose}
      />,
    );

    const fileBtn = await screen.findByRole("button", { name: "添加文件" });
    const folderBtn = screen.getByRole("button", { name: "添加文件夹" });
    const planBtn = screen.getByRole("button", { name: "Plan 模式" });
    const goalBtn = screen.getByRole("button", { name: "目标模式" });

    expect(fileBtn).toBeInTheDocument();
    expect(folderBtn).toBeInTheDocument();
    expect(planBtn).toBeInTheDocument();
    expect(goalBtn).toBeEnabled();

    fireEvent.click(planBtn);
    expect(onSelectPlanMode).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(goalBtn);
    expect(onSelectGoalMode).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("toggles collapsible search bar when clicking search trigger and collapses on 收起", async () => {
    setupRuntime();
    const onQuery = vi.fn();

    render(<InputPicker {...pickerProps} mode="all" onQuery={onQuery} />);

    const searchTrigger = await screen.findByRole("button", { name: "搜索引用" });
    expect(screen.queryByPlaceholderText("搜索名称、Skill、扩展…")).not.toBeInTheDocument();

    fireEvent.click(searchTrigger);

    const searchInput = screen.getByRole("textbox", { name: "搜索引用" });
    expect(searchInput).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "添加文件" })).not.toBeInTheDocument();

    const collapseBtn = screen.getByRole("button", { name: "收起搜索" });
    fireEvent.click(collapseBtn);

    expect(screen.queryByPlaceholderText("搜索名称、Skill、扩展…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加文件" })).toBeInTheDocument();
  });

  it("handles Escape key to clear query then collapse search", async () => {
    setupRuntime();
    const onQuery = vi.fn();

    const { rerender } = render(
      <InputPicker {...pickerProps} query="test" mode="all" onQuery={onQuery} />,
    );

    const searchInput = await screen.findByRole("textbox", { name: "搜索引用" });
    expect(searchInput).toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(onQuery).toHaveBeenCalledWith("");

    rerender(<InputPicker {...pickerProps} query="" mode="all" onQuery={onQuery} />);
    const emptyInput = screen.getByRole("textbox", { name: "搜索引用" });
    fireEvent.keyDown(emptyInput, { key: "Escape" });

    expect(screen.queryByPlaceholderText("搜索名称、Skill、扩展…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加文件" })).toBeInTheDocument();
  });

  it("renders redesigned category tabs without 文件 and toggles active selection", async () => {
    setupRuntime();

    render(<InputPicker {...pickerProps} mode="all" />);

    const tabs = ["全部", "Skill", "智能体", "MCP", "插件", "会话"];
    for (const label of tabs) {
      expect(await screen.findByRole("tab", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("tab", { name: "文件" })).not.toBeInTheDocument();

    const skillTab = screen.getByRole("tab", { name: "Skill" });
    expect(skillTab).toHaveAttribute("aria-selected", "false");

    fireEvent.click(skillTab);
    expect(skillTab).toHaveAttribute("aria-selected", "true");
  });
  it("selects custom agents through the existing reference picker and shows provider details", async () => {
    setupRuntime({ listAgentTypes: vi.fn().mockResolvedValue({ agents: [{
      name: "luna-work", description: "负责实现", source: "/data/agents/luna-work.toml",
      baseRole: "worker", providerId: "volcengine", modelId: "deepseek-v4.1-flash", enabled: true, available: true,
    }] }) });
    const onChoose = vi.fn();
    render(<InputPicker {...pickerProps} mode="all" onChoose={onChoose} />);
    fireEvent.click(screen.getByRole("tab", { name: "智能体" }));
    const option = await screen.findByRole("option", { name: /luna-work/ });
    expect(option).toHaveTextContent("volcengine / deepseek-v4.1-flash");
    fireEvent.click(option);
    expect(onChoose).toHaveBeenCalledWith({ kind: "agent", source: "luna-work" });
  });

  it("does not scan workspace files and respects slash commandAvailability", async () => {
    const findWorkspaceFiles = vi.fn();
    const listWorkspaceDirectory = vi.fn();
    setupRuntime({ findWorkspaceFiles, listWorkspaceDirectory });
    const onCommand = vi.fn();

    const { rerender } = render(
      <InputContextProvider sessionId="session-1" workspaceRoot="/work/main" ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <InputPicker {...pickerProps} mode="all" query="app" onCommand={onCommand} />
      </InputContextProvider>,
    );

    await screen.findByText("没有匹配项");
    expect(findWorkspaceFiles).not.toHaveBeenCalled();
    expect(listWorkspaceDirectory).not.toHaveBeenCalled();

    rerender(
      <InputContextProvider sessionId="session-1" workspaceRoot="/work/main" ready onAdd={vi.fn()} onSettings={vi.fn()}>
        <InputPicker
          {...pickerProps}
          mode="commands"
          query=""
          onCommand={onCommand}
          commandAvailability={{ compact: false, fork: true, review: true }}
        />
      </InputContextProvider>,
    );

    const compactOption = await screen.findByRole("option", { name: /\/compact/ });
    expect(compactOption).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(compactOption);
    expect(onCommand).not.toHaveBeenCalled();

    const reviewOption = screen.getByRole("option", { name: /\/review/ });
    fireEvent.click(reviewOption);
    expect(onCommand).toHaveBeenCalledWith("review");
  });

  it("renders distinct functional icons for all slash commands and disables /status when unavailable", async () => {
    setupRuntime();
    const onCommand = vi.fn();

    render(
      <InputPicker
        {...pickerProps}
        mode="commands"
        onCommand={onCommand}
        commandAvailability={{ status: false }}
      />,
    );

    const statusOption = await screen.findByRole("option", { name: /\/status/ });
    expect(statusOption).toHaveTextContent("查看当前上下文用量");
    expect(statusOption).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(statusOption);
    expect(onCommand).not.toHaveBeenCalled();

    for (const cmd of SLASH_COMMANDS) {
      const option = screen.getByRole("option", { name: new RegExp(cmd.label) });
      const iconWrapper = option.querySelector(`[data-command-icon="${cmd.id}"]`);
      expect(iconWrapper).not.toBeNull();
      const svg = iconWrapper?.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg?.querySelector('path[d="m10.5 4-5 8"]')).toBeNull();
    }
  });

});
