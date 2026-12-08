import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  WorkspaceDock,
  WorkspaceDockToggle,
  type WorkspaceTab,
  type WorkspaceToolKind,
} from "./WorkspaceDock.js";

function Harness({ initialTabs = [
  { id: "review", kind: "review" },
  { id: "files", kind: "files" },
] }: { initialTabs?: WorkspaceTab[] }) {
  const [tabs, setTabs] = useState<WorkspaceTab[]>(initialTabs);
  const [active, setActive] = useState<string | undefined>(initialTabs[0]?.id);
  const [expanded, setExpanded] = useState(false);

  function addTool(tool: WorkspaceToolKind) {
    const browserIndex = tabs.filter((item) => item.kind === "browser").length + 1;
    const tab = tool === "terminal"
      ? { id: `terminal-${tabs.length + 1}`, kind: tool, title: `终端 ${tabs.length + 1}` }
      : tool === "browser"
        ? { id: `browser-${browserIndex}`, kind: tool, title: browserIndex === 1 ? "新标签页" : `新标签页 ${browserIndex}` }
        : { id: tool, kind: tool };
    setTabs((current) => current.some((item) => item.kind === tool && tool !== "terminal" && tool !== "browser")
      ? current
      : [...current, tab]);
    setActive(tab.id);
  }

  function closeTab(id: string) {
    setTabs((current) => {
      const index = current.findIndex((item) => item.id === id);
      const next = current.filter((item) => item.id !== id);
      if (active === id) setActive(next[Math.min(index, next.length - 1)]?.id);
      return next;
    });
  }

  return (
      <WorkspaceDock
      activeTabId={active}
      availableTools={["review", "terminal", "files", "browser"]}
      expanded={expanded}
      openTabs={tabs}
      onAddTool={addTool}
      onCloseTab={closeTab}
      onSelectTab={setActive}
      onToggleExpanded={() => setExpanded((current) => !current)}
      renderTab={(tab) => <div>{tab.kind === "review" ? "审阅内容" : tab.kind === "terminal" ? "终端内容" : tab.kind === "browser" ? "网页内容" : "文件内容"}</div>}
    />
  );
}

describe("WorkspaceDock", () => {
  it("shows a picker when no tool tab is open", () => {
    const { container } = render(<Harness initialTabs={[]} />);

    const emptyStatus = screen.getByRole("status");
    expect(emptyStatus).toHaveTextContent("打开工作区");
    expect(emptyStatus).not.toHaveTextContent("查看代码改动、浏览文件、运行命令或预览网页");
    expect(container.querySelector(".workspace-dock__empty-hero")).not.toBeInTheDocument();

    const reviewBtn = screen.getByRole("button", { name: "审查" });
    expect(reviewBtn).toBeInTheDocument();
    expect(reviewBtn).toHaveAccessibleDescription("查看代码改动与 Git 提交状态");
    expect(reviewBtn.querySelector(".workspace-dock__empty-option-arrow svg")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "终端" })).toHaveAccessibleDescription("在当前项目目录中运行命令");
    expect(screen.getByRole("button", { name: "文件" })).toHaveAccessibleDescription("浏览项目目录与查看文件内容");
    expect(screen.getByRole("button", { name: "网页" })).toHaveAccessibleDescription("打开网页或预览本地运行的服务");

    fireEvent.click(screen.getByRole("button", { name: "终端" }));
    expect(screen.getByRole("tab", { name: "终端 1" })).toHaveAttribute("aria-selected", "true");
  });

  it("adds and switches tool windows while keeping inactive content mounted", () => {
    render(<Harness />);

    expect(screen.getByRole("tab", { name: "审查" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("审阅内容")).toBeVisible();
    expect(screen.getByText("文件内容")).toBeInTheDocument();
    expect(screen.getByText("文件内容").closest("[role=tabpanel]")).toHaveAttribute("hidden");

    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "终端" }));

    expect(screen.getByRole("tab", { name: "终端 3" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("终端内容")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "文件" }));
    expect(screen.getByText("文件内容")).toBeVisible();
    expect(screen.getByText("终端内容")).toBeInTheDocument();
  });

  it("opens the add-window menu on the first click", () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));

    expect(screen.getByRole("menu", { name: "添加窗口" })).toBeVisible();
  });

  it("allows multiple terminal tabs while keeping review and files singletons", () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "终端" }));
    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "终端" }));

    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(screen.getByRole("tab", { name: "终端 3" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "终端 4" })).toBeInTheDocument();
  });

  it("allows multiple browser tabs while keeping each tab addressable", () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "网页" }));
    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "网页" }));

    expect(screen.getByRole("tab", { name: "新标签页" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "新标签页 2" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByText("网页内容")).toHaveLength(2);
  });

  it("supports workspace expansion and closing a tool window", () => {
    const { container } = render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "展开工作区" }));
    expect(container.querySelector(".workspace-dock")).toHaveClass("workspace-dock--expanded");
    expect(screen.getByRole("button", { name: "收缩工作区" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "收缩工作区" }).querySelector("svg"))
      .toHaveAttribute("data-icon", "exit-fullscreen");
    expect(screen.queryByRole("button", { name: "关闭工作区工具" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭文件" }));
    expect(screen.queryByRole("tab", { name: "文件" })).not.toBeInTheDocument();
  });

  it("uses paired diagonal-arrow glyphs for workspace expansion and collapse", () => {
    render(<Harness />);

    const expand = screen.getByRole("button", { name: "展开工作区" });
    expect(expand.querySelector("svg")).toHaveAttribute("viewBox", "0 0 24 24");
    expect(expand.querySelector("path"))
      .toHaveAttribute("d", "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7");

    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "收缩工作区" }).querySelector("path"))
      .toHaveAttribute("d", "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7");
  });

  it("uses a rounded workspace toggle glyph", () => {
    render(<WorkspaceDockToggle open={false} onClick={() => undefined} />);

    const toggle = screen.getByRole("button", { name: "打开工作区工具" });
    expect(toggle.querySelector("rect")).toHaveAttribute("rx", "3");
    expect(toggle.querySelector("path")).toHaveAttribute("stroke-linecap", "round");
  });

  it("uses a diff document glyph for review", () => {
    render(<Harness initialTabs={[]} />);

    const review = screen.getByRole("button", { name: "审查" });
    expect(review.querySelector("path"))
      .toHaveAttribute("d", "M5 2.5h7l3 3v12H5zM12 2.5v3h3M7.5 10h4M9.5 8v4M7.5 14h4");
  });

  it("uses a rounded folder glyph for files", () => {
    render(<Harness initialTabs={[]} />);

    expect(screen.getByRole("button", { name: "文件" }).querySelector("path"))
      .toHaveAttribute("d", "M3 8V6.5A1.5 1.5 0 0 1 4.5 5h4l1.5 2h5.5A1.5 1.5 0 0 1 17 8.5V14.5A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5Z");
  });

  it("uses an SVG plus glyph for add window trigger", () => {
    render(<Harness />);

    const addButton = screen.getByRole("button", { name: "添加窗口" });
    const svg = addButton.querySelector("svg");
    expect(svg).toBeInTheDocument();
    expect(svg).toHaveAttribute("viewBox", "0 0 20 20");
    expect(svg?.querySelector("path")).toHaveAttribute("d", "M10 4.5v11M4.5 10h11");
  });

  it("renders plan tab when openTabs contains plan tab, and renders its content", () => {
    render(
      <Harness
        initialTabs={[
          { id: "plan", kind: "plan" },
          { id: "files", kind: "files" },
        ]}
      />,
    );

    const planTab = screen.getByRole("tab", { name: "计划" });
    expect(planTab).toBeInTheDocument();
    expect(planTab).toHaveAttribute("aria-selected", "true");
  });

  it("does not offer plan tab in add-window menu or empty state when availableTools excludes plan", () => {
    // Empty state
    const { rerender } = render(<Harness initialTabs={[]} />);
    expect(screen.queryByRole("button", { name: "计划" })).not.toBeInTheDocument();

    // Add window menu
    rerender(<Harness initialTabs={[{ id: "files", kind: "files" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    expect(screen.queryByRole("menuitem", { name: "计划" })).not.toBeInTheDocument();
  });

  it("applies single-item modifier to empty state list when only one tool is available", () => {
    const { container } = render(
      <WorkspaceDock
        activeTabId={undefined}
        availableTools={["browser"]}
        expanded={true}
        openTabs={[]}
        onAddTool={() => {}}
        onCloseTab={() => {}}
        onSelectTab={() => {}}
        onToggleExpanded={() => {}}
        renderTab={() => null}
      />,
    );

    const emptyList = container.querySelector(".workspace-dock__empty-list");
    expect(emptyList).toBeInTheDocument();
    expect(emptyList).toHaveClass("workspace-dock__empty-list--single");
    expect(screen.getByRole("button", { name: "网页" })).toBeInTheDocument();
  });

  it("renders opened files as top-level tabs sharing one mounted panel and shows session title return button when expanded", () => {
    const renderCalls: string[] = [];
    const onToggleExpanded = vi.fn();
    const { container } = render(
      <WorkspaceDock
        activeTabId="file:test_p1.py"
        availableTools={["files", "terminal"]}
        expanded={true}
        sessionTitle="Wallpaper 回归测试"
        openTabs={[
          { id: "file:test_p1.py", kind: "files", filePath: "wallpaper/tests/test_p1.py", title: "test_p1.py", modified: true },
          { id: "file:README.md", kind: "files", filePath: "README.md", title: "README.md" },
          { id: "terminal-1", kind: "terminal", title: "终端 1" },
        ]}
        onAddTool={() => undefined}
        onCloseTab={() => undefined}
        onSelectTab={() => undefined}
        onToggleExpanded={onToggleExpanded}
        renderTab={(tab) => {
          renderCalls.push(tab.id);
          return <div>{tab.title}</div>;
        }}
      />,
    );

    const backBtn = screen.getByRole("button", { name: "Wallpaper 回归测试" });
    expect(backBtn).toBeInTheDocument();
    fireEvent.click(backBtn);
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("tab", { name: "test_p1.py" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "README.md" })).toBeInTheDocument();
    expect(container.querySelector(".workspace-dock__tab-dot")).toBeInTheDocument();
    expect(container.querySelector(".workspace-dock__tab-sep")).toBeInTheDocument();
    // Both file tabs share one mounted files tabpanel (plus one terminal tabpanel = 2 total)
    expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);
    expect(renderCalls).toEqual(["file:test_p1.py", "terminal-1"]);
  });

  it("keeps expanded add-window menu and tab context menu interactive even when unrelated panes scroll", () => {
    const onAddTool = vi.fn();
    const onCloseTab = vi.fn();
    const { container } = render(
      <>
        <div data-testid="unrelated-scroll" />
        <WorkspaceDock
          activeTabId="file:AGENTS.md"
          availableTools={["files", "terminal", "browser"]}
          expanded={true}
          sessionTitle="测试对话"
          openTabs={[
            { id: "file:AGENTS.md", kind: "files", filePath: "AGENTS.md", title: "AGENTS.md" },
            { id: "file:README.md", kind: "files", filePath: "README.md", title: "README.md" },
          ]}
          onAddTool={onAddTool}
          onCloseTab={onCloseTab}
          onSelectTab={() => undefined}
          onToggleExpanded={() => undefined}
          renderTab={(tab) => <div>{tab.title}</div>}
        />
      </>,
    );

    // Open '+' dropdown in expanded mode, fire an unrelated scroll event, and select '终端'
    fireEvent.click(screen.getByRole("button", { name: "添加窗口" }));
    expect(screen.getByRole("menu", { name: "添加窗口" })).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId("unrelated-scroll"));
    expect(screen.getByRole("menu", { name: "添加窗口" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "终端" }));
    expect(onAddTool).toHaveBeenCalledWith("terminal");

    // Right-click tab wrapper in expanded mode, fire an unrelated scroll event, and click '关闭其他标签页'
    const firstTabPill = container.querySelector(".workspace-dock__tab")!;
    fireEvent.contextMenu(firstTabPill, { clientX: 200, clientY: 20 });
    expect(screen.getByRole("menu", { name: "标签操作：AGENTS.md" })).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId("unrelated-scroll"));
    expect(screen.getByRole("menu", { name: "标签操作：AGENTS.md" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    expect(onCloseTab).toHaveBeenCalledWith("file:README.md");
  });
});

