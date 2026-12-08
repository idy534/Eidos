import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ArtifactProvider } from "./ArtifactContext.js";
import { WorkspaceExplorer } from "./WorkspaceExplorer.js";

const shikiMock = vi.hoisted(() => ({ codeToHtml: vi.fn() }));
vi.mock("shiki", () => shikiMock);
vi.mock("shiki/bundle/web", () => shikiMock);
vi.mock("./PdfViewer.js", () => ({
  PdfViewer: ({ onOpenExternal }: { onOpenExternal?: () => void }) => (
    <div data-testid="pdf-viewer">
      {onOpenExternal && <button onClick={onOpenExternal}>Open externally</button>}
    </div>
  ),
}));

function highlightedCode(code: string): string {
  const lines = code.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return `<pre class="shiki"><code>${lines.map((line, index) => (
    `<span class="line" data-source-line="${index + 1}"><span>${line}</span></span>`
  )).join("\n")}</code></pre>`;
}

beforeEach(() => {
  shikiMock.codeToHtml.mockReset();
  shikiMock.codeToHtml.mockImplementation(async (code: string) => highlightedCode(code));
});

afterEach(() => {
  vi.unstubAllGlobals();
});


describe("WorkspaceExplorer", () => {
  it("keeps draft PDF previews inside Eidos until a Session exists", async () => {
    vi.stubGlobal("eidosRuntime", {
      prepareWorkspacePreview: vi.fn().mockResolvedValue("eidos-preview://draft/report.pdf"),
      releaseWorkspacePreview: vi.fn().mockResolvedValue(undefined),
      onNotification: vi.fn(() => () => undefined),
    });
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [{
        name: "report.pdf",
        relativePath: "report.pdf",
        kind: "file" as const,
        sizeBytes: 8,
      }],
      truncated: false,
    }));
    const readPreview = vi.fn(async () => ({
      path: "report.pdf",
      kind: "pdf" as const,
      sizeBytes: 8,
      truncated: false,
    }));
    const actions = {
      sessionId: "draft-session-a",
      projectId: "project-a",
      executionRoot: "/workspace",
      openFile: vi.fn(),
      openBrowser: vi.fn(),
    };

    render(
      <ArtifactProvider value={actions}>
        <WorkspaceExplorer
          sessionId="draft-session-a"
          listDirectory={listDirectory}
          readPreview={readPreview}
        />
      </ArtifactProvider>,
    );

    fireEvent.click(await screen.findByText("report.pdf"));
    expect(await screen.findByTestId("pdf-viewer")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open externally" }),
    ).not.toBeInTheDocument();
  });

  it("loads folders lazily and previews a file with one click", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => (
      path === "."
        ? {
            path: ".",
            entries: [{ name: "docs", relativePath: "docs", kind: "directory" as const }],
            truncated: false,
          }
        : {
            path: "docs",
            entries: [{
              name: "README.md",
              relativePath: "docs/README.md",
              kind: "file" as const,
              sizeBytes: 8,
            }],
            truncated: false,
          }
    ));
    const readPreview = vi.fn(async () => ({
      path: "docs/README.md",
      kind: "markdown" as const,
      sizeBytes: 8,
      truncated: false,
      content: "# Hello\n",
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    expect(await screen.findByText("docs")).toBeInTheDocument();
    expect(listDirectory).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "展开 docs" }));
    expect(await screen.findByText("README.md")).toBeInTheDocument();
    expect(listDirectory).toHaveBeenCalledWith("session-a", "docs");
    fireEvent.click(screen.getByText("README.md"));

    expect(await screen.findByRole("heading", { name: "Hello" })).toBeInTheDocument();
    expect(readPreview).toHaveBeenCalledWith("session-a", "docs/README.md");
  });

  it("uses one compact preview bar without redundant file headings or metadata", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [{
        name: "sample.test.js",
        relativePath: "tests/sample.test.js",
        kind: "file" as const,
        sizeBytes: 143,
      }],
      truncated: false,
    }));
    const readPreview = vi.fn(async () => ({
      path: "tests/sample.test.js",
      kind: "code" as const,
      sizeBytes: 143,
      truncated: false,
      content: "const test = require(\"node:test\");",
      language: "javascript",
    }));
    const { container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        layout="side"
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    fireEvent.click(await screen.findByText("sample.test.js"));
    expect(await screen.findByRole("tab", { name: "tests/sample.test.js" })).toBeInTheDocument();
    expect(screen.queryByText("tests/sample.test.js")).not.toBeInTheDocument();
    expect(screen.queryByText("143 B")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新" })).not.toBeInTheDocument();
    expect(screen.queryByText("当前文件 · 143 bytes")).not.toBeInTheDocument();
    expect(screen.queryByText("提出修改意见")).not.toBeInTheDocument();
    expect(screen.queryByText("Files")).not.toBeInTheDocument();
    expect(container.querySelector(".workspace-preview-bar")).toBeInTheDocument();
    expect(container.querySelector(".workspace-preview-header")).not.toBeInTheDocument();
  });

  it("shows distinct icons for common file formats and a generic fallback", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [
        { name: "app.js", relativePath: "app.js", kind: "file" as const, sizeBytes: 8 },
        { name: "main.go", relativePath: "main.go", kind: "file" as const, sizeBytes: 8 },
        { name: "README.md", relativePath: "README.md", kind: "file" as const, sizeBytes: 8 },
        { name: "tool.py", relativePath: "tool.py", kind: "file" as const, sizeBytes: 8 },
        { name: "notes.txt", relativePath: "notes.txt", kind: "file" as const, sizeBytes: 8 },
        { name: "slides.pptx", relativePath: "slides.pptx", kind: "file" as const, sizeBytes: 8 },
        { name: "table.xlsx", relativePath: "table.xlsx", kind: "file" as const, sizeBytes: 8 },
        { name: "unknown.custom", relativePath: "unknown.custom", kind: "file" as const, sizeBytes: 8 },
      ],
      truncated: false,
    }));
    const { container } = render(
      <WorkspaceExplorer sessionId="session-a" listDirectory={listDirectory} />,
    );

    await screen.findByText("app.js");
    expect(container.querySelector('[data-file-icon="javascript"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="go"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="markdown"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="python"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="text"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="presentation"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="table"]')).toBeInTheDocument();
    expect(container.querySelector('[data-file-icon="generic"]')).toBeInTheDocument();
  });

  it("keeps multiple opened files as preview tabs", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [
        { name: "one.md", relativePath: "one.md", kind: "file" as const, sizeBytes: 8 },
        { name: "two.md", relativePath: "two.md", kind: "file" as const, sizeBytes: 8 },
      ],
      truncated: false,
    }));
    const readPreview = vi.fn(async (_sessionId: string, path: string) => ({
      path,
      kind: "markdown" as const,
      sizeBytes: 8,
      truncated: false,
      content: `# ${path}`,
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    fireEvent.click(await screen.findByText("one.md"));
    expect(await screen.findByRole("heading", { name: "one.md" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("two.md"));
    expect(await screen.findByRole("heading", { name: "two.md" })).toBeInTheDocument();

    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "one.md" }).querySelector('[data-file-icon="markdown"]')).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "two.md" }).querySelector('[data-file-icon="markdown"]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "one.md" }));
    expect(await screen.findByRole("heading", { name: "one.md" })).toBeInTheDocument();
  });

  it("shows typed unavailable and truncated states", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [{
        name: "archive.zip",
        relativePath: "archive.zip",
        kind: "file" as const,
        sizeBytes: 20,
      }],
      truncated: true,
    }));
    const readPreview = vi.fn(async () => ({
      path: "archive.zip",
      kind: "unavailable" as const,
      sizeBytes: 20,
      truncated: false,
      reason: "unsupported" as const,
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    expect(await screen.findByText("目录内容已截断")).toBeInTheDocument();
    fireEvent.click(screen.getByText("archive.zip"));
    await waitFor(() => {
      expect(screen.getByText("此文件类型暂不支持预览")).toBeInTheDocument();
    });
  });

  it("reloads the execution root and clears the selected file when executionKey changes", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [{
        name: "README.md",
        relativePath: "README.md",
        kind: "file" as const,
        sizeBytes: 8,
      }],
      truncated: false,
    }));
    const readPreview = vi.fn(async () => ({
      path: "README.md",
      kind: "markdown" as const,
      sizeBytes: 8,
      truncated: false,
      content: "# Root A\n",
    }));
    const onSelectedFileChange = vi.fn();
    const { rerender } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        executionKey="local:/workspace-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        onSelectedFileChange={onSelectedFileChange}
      />,
    );

    fireEvent.click(await screen.findByText("README.md"));
    expect(await screen.findByRole("heading", { name: "Root A" })).toBeInTheDocument();
    expect(onSelectedFileChange).toHaveBeenLastCalledWith("README.md");

    rerender(
      <WorkspaceExplorer
        sessionId="session-a"
        executionKey="worktree:/workspace-b"
        listDirectory={listDirectory}
        readPreview={readPreview}
        onSelectedFileChange={onSelectedFileChange}
      />,
    );

    await waitFor(() => expect(listDirectory).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("heading", { name: "Root A" })).not.toBeInTheDocument();
    expect(onSelectedFileChange).toHaveBeenLastCalledWith(undefined);
  });

  it("exposes side and expanded layouts to the workspace dock", async () => {
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    const { container, rerender } = render(
      <WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />,
    );
    await screen.findByText("Workspace 中没有可显示的文件");
    expect(container.querySelector(".workspace-explorer")).toHaveClass("workspace-explorer--side");
    const sideSplitter = screen.getByRole("separator", { name: "调整文件树大小" });
    expect(sideSplitter).toHaveAttribute("aria-valuemin", "88");
    expect(sideSplitter).toHaveAttribute("aria-valuemax", "512");
    expect(sideSplitter).toHaveAttribute("aria-valuenow", "88");
    fireEvent.pointerDown(sideSplitter, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(sideSplitter, { clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(sideSplitter, { clientY: 120, pointerId: 1 });
    expect(container.querySelector(".workspace-explorer")?.getAttribute("style"))
      .toContain("--workspace-tree-size");

    rerender(
      <WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />,
    );
    expect(container.querySelector(".workspace-explorer")).toHaveClass("workspace-explorer--expanded");
    const expandedSplitter = screen.getByRole("separator", { name: "调整文件树大小" });
    expect(expandedSplitter).toHaveAttribute("aria-orientation", "vertical");
    fireEvent.keyDown(expandedSplitter, { key: "ArrowLeft" });
    expect(container.querySelector(".workspace-explorer")?.getAttribute("style"))
      .toContain("--workspace-tree-size");
  });

  it("measures the file tree after the async root listing mounts it", async () => {
    const previousResizeObserver = globalThis.ResizeObserver;
    const hadResizeObserver = "ResizeObserver" in globalThis;
    const getBoundingClientRectSpy = vi.spyOn(
      HTMLElement.prototype,
      "getBoundingClientRect",
    ).mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("workspace-tree-scroll")) {
        return {
          bottom: 144,
          height: 144,
          left: 0,
          right: 320,
          top: 0,
          width: 320,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return new DOMRect();
    });

    class TestResizeObserver {
      constructor(_callback: ResizeObserverCallback) {}

      observe(_target: Element): void {}

      disconnect(): void {}
    }

    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: TestResizeObserver,
    });

    try {
      const listDirectory = vi.fn(async () => ({
        path: ".",
        entries: [{
          name: "README.md",
          relativePath: "README.md",
          kind: "file" as const,
          sizeBytes: 8,
        }],
        truncated: false,
      }));
      const { container } = render(
        <WorkspaceExplorer
          sessionId="session-a"
          layout="side"
          listDirectory={listDirectory}
        />,
      );

      await screen.findByText("README.md");
      await waitFor(() => {
        expect(container.querySelector('[role="tree"]')).toHaveStyle({ height: "144px" });
      });
    } finally {
      getBoundingClientRectSpy.mockRestore();
      if (hadResizeObserver) {
        Object.defineProperty(globalThis, "ResizeObserver", {
          configurable: true,
          value: previousResizeObserver,
        });
      } else {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      }
    }
  });

  it.each([320, 480])("uses the previous %ipx side width when expanding Files", async (sideWidth) => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, this.classList.contains("workspace-explorer--expanded") ? 1200 : sideWidth, 600);
      });
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    try {
      const { container, rerender } = render(
        <WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />,
      );
      await screen.findByText("Workspace 中没有可显示的文件");
      rerender(<WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />);
      const splitter = screen.getByRole("separator", { name: "调整文件树大小" });
      expect(splitter).toHaveAttribute("aria-valuenow", String(sideWidth));
      expect(container.querySelector(".workspace-explorer"))
        .toHaveStyle({ "--workspace-tree-size": `${sideWidth}px`, "--workspace-tree-divider": `${sideWidth}px` });

      fireEvent.keyDown(splitter, { key: "ArrowLeft" });
      rerender(<WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />);
      expect(screen.getByRole("separator", { name: "调整文件树大小" })).toHaveAttribute("aria-valuenow", "88");
      rerender(<WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />);
      expect(screen.getByRole("separator", { name: "调整文件树大小" }))
        .toHaveAttribute("aria-valuenow", String(sideWidth + 16));
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("tracks side resizes before expansion and keeps room for the preview", async () => {
    let sideWidth = 320;
    const observers: Array<{ target: Element; callback: () => void }> = [];
    const previousResizeObserver = globalThis.ResizeObserver;
    class TestResizeObserver {
      constructor(private callback: () => void) {}
      observe(target: Element) { observers.push({ target, callback: this.callback }); }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, this.classList.contains("workspace-explorer--expanded") ? 700 : sideWidth, 600);
      });
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    try {
      const { container, rerender } = render(
        <WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />,
      );
      await screen.findByText("Workspace 中没有可显示的文件");
      sideWidth = 450;
      act(() => observers.filter(({ target }) => target === container.querySelector(".workspace-explorer"))
        .forEach(({ callback }) => callback()));
      rerender(<WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />);
      const splitter = screen.getByRole("separator", { name: "调整文件树大小" });
      expect(splitter).toHaveAttribute("aria-valuenow", "380");
      expect(splitter).toHaveAttribute("aria-valuemax", "380");
      expect(container.querySelector(".workspace-explorer")).toHaveStyle({ "--workspace-tree-size": "380px" });
      sideWidth = 340;
      rerender(<WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />);
      rerender(<WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />);
      expect(screen.getByRole("separator", { name: "调整文件树大小" })).toHaveAttribute("aria-valuenow", "340");
    } finally {
      rectSpy.mockRestore();
      vi.stubGlobal("ResizeObserver", previousResizeObserver);
    }
  });

  it("uses the full workspace bounds while the Dock expansion animation starts", async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, this.classList.contains("workspace-body") ? 1100 : 320, 600);
      });
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    try {
      const { rerender } = render(<div className="workspace-body">
        <WorkspaceExplorer sessionId="session-a" layout="side" listDirectory={listDirectory} />
      </div>);
      await screen.findByText("Workspace 中没有可显示的文件");
      rerender(<div className="workspace-body">
        <WorkspaceExplorer sessionId="session-a" layout="expanded" listDirectory={listDirectory} />
      </div>);
      const splitter = screen.getByRole("separator", { name: "调整文件树大小" });
      expect(splitter).toHaveAttribute("aria-valuenow", "320");
      expect(splitter).toHaveAttribute("aria-valuemax", "780");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("shows an idle preview until a file read actually starts and after its last tab closes", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".", entries: [{ name: "one.txt", relativePath: "one.txt", kind: "file" as const }], truncated: false,
    }));
    let finishRead!: (preview: { path: string; kind: "text"; content: string; sizeBytes: number; truncated: boolean }) => void;
    const readPreview = vi.fn(() => new Promise<Parameters<typeof finishRead>[0]>((resolve) => { finishRead = resolve; }));
    render(<WorkspaceExplorer sessionId="session-a" listDirectory={listDirectory} readPreview={readPreview} />);
    expect(screen.getByText("选择文件以查看预览")).toBeInTheDocument();
    expect(screen.queryByText("正在读取文件…")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByText("one.txt"));
    expect(screen.getByText("正在读取文件…")).toBeInTheDocument();
    await act(async () => finishRead({ path: "one.txt", kind: "text", content: "File content", sizeBytes: 12, truncated: false }));
    expect(await screen.findByText("File content")).toBeInTheDocument();
    expect(screen.queryByText("正在读取文件…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭 one.txt" }));
    expect(screen.getByText("选择文件以查看预览")).toBeInTheDocument();
    expect(screen.queryByText("正在读取文件…")).not.toBeInTheDocument();
    expect(readPreview).toHaveBeenCalledTimes(1);
  });

  it("refreshes only the affected loaded subtree after watcher invalidation", async () => {
    let notify: ((paths: string[]) => void) | undefined;
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => ({
      path,
      entries: path === "."
        ? [{ name: "src", relativePath: "src", kind: "directory" as const }]
        : [{ name: "index.ts", relativePath: "src/index.ts", kind: "file" as const }],
      truncated: false,
    }));
    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={vi.fn()}
        subscribeChanges={(_sessionId, callback) => {
          notify = callback;
          return () => undefined;
        }}
      />,
    );

    expect(await screen.findByText("src")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开 src" }));
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    const callsBefore = listDirectory.mock.calls.length;
    notify?.(["src/index.ts"]);
    await waitFor(() => expect(listDirectory.mock.calls.length).toBe(callsBefore + 1));
    expect(listDirectory).toHaveBeenLastCalledWith("session-a", "src");
  });

  it("opens the requested file preview immediately when openRequest is provided", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [
        { name: "sunset.js", relativePath: "sunset.js", kind: "file" as const, sizeBytes: 50 },
        { name: "other.js", relativePath: "other.js", kind: "file" as const, sizeBytes: 20 },
      ],
      truncated: false,
    }));
    const readPreview = vi.fn(async () => ({
      path: "sunset.js",
      kind: "code" as const,
      sizeBytes: 50,
      truncated: false,
      content: "console.log('sunset');",
      language: "javascript",
    }));

    const { rerender, container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "sunset.js", requestId: 1 }}
      />,
    );

    await waitFor(() => expect(container.querySelector(".workspace-code-preview"))
      .toHaveTextContent("console.log('sunset');"));
    expect(readPreview).toHaveBeenCalledWith("session-a", "sunset.js");

    const readPreview2 = vi.fn(async () => ({
      path: "other.js",
      kind: "code" as const,
      sizeBytes: 20,
      truncated: false,
      content: "console.log('other');",
      language: "javascript",
    }));
    rerender(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview2}
        openRequest={{ path: "other.js", requestId: 2 }}
      />,
    );
    await waitFor(() => expect(readPreview2).toHaveBeenCalledWith("session-a", "other.js"));
    await waitFor(() => expect(container.querySelector(".workspace-code-preview"))
      .toHaveTextContent("console.log('other');"));
  });

  it("repositions and selects the requested column when the same file is opened again", async () => {
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    const readPreview = vi.fn(async () => ({
      path: "src/target.txt",
      kind: "text" as const,
      sizeBytes: 16,
      truncated: false,
      content: "alpha\nbeta\ngamma",
    }));
    const scrolled: HTMLElement[] = [];
    const originalRangeRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, right: 0 }),
    });
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolled.push(this);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    try {
      const { rerender } = render(
        <WorkspaceExplorer
          sessionId="session-a"
          listDirectory={listDirectory}
          readPreview={readPreview}
          openRequest={{ path: "src/target.txt", requestId: 1, line: 2, column: 2 }}
        />,
      );

      await waitFor(() => expect(window.getSelection()?.toString()).toBe("e"));
      expect(scrolled.at(-1)).toHaveClass("preview-line");

      rerender(
        <WorkspaceExplorer
          sessionId="session-a"
          listDirectory={listDirectory}
          readPreview={readPreview}
          openRequest={{ path: "src/target.txt", requestId: 2, line: 3, column: 3 }}
        />,
      );

      await waitFor(() => expect(window.getSelection()?.toString()).toBe("m"));
      expect(scrolled).toHaveLength(2);
      expect(readPreview).toHaveBeenCalledTimes(1);
    } finally {
      if (originalRangeRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRangeRect);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    }
  });

  it("reapplies line navigation after asynchronous code highlighting", async () => {
    let finishHighlight: ((html: string) => void) | undefined;
    shikiMock.codeToHtml.mockImplementationOnce(() => new Promise<string>((resolve) => {
      finishHighlight = resolve;
    }));
    const code = "alpha\nbeta\ngamma";
    const readPreview = vi.fn(async () => ({
      path: "src/target.ts",
      kind: "code" as const,
      sizeBytes: code.length,
      truncated: false,
      content: code,
      language: "typescript",
    }));
    const { container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={vi.fn(async () => ({ path: ".", entries: [], truncated: false }))}
        readPreview={readPreview}
        openRequest={{ path: "src/target.ts", requestId: 1, line: 2 }}
      />,
    );

    await waitFor(() => expect(finishHighlight).toBeTypeOf("function"));
    await waitFor(() => expect(window.getSelection()?.toString()).toBe("beta"));
    window.getSelection()?.removeAllRanges();

    await act(async () => {
      finishHighlight?.(highlightedCode(code));
      await Promise.resolve();
    });

    await waitFor(() => expect(container.querySelector(".workspace-code-preview")).toBeInTheDocument());
    await waitFor(() => expect(window.getSelection()?.toString()).toBe("beta"));
    expect(container.querySelector('[data-source-line="2"]')).toBeInTheDocument();
  });

  it("maps a Markdown source line to its rendered block", async () => {
    const scrollTargets: HTMLElement[] = [];
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(function (this: HTMLElement) {
        scrollTargets.push(this);
      }),
    });
    try {
      render(
        <WorkspaceExplorer
          sessionId="session-a"
          listDirectory={vi.fn(async () => ({ path: ".", entries: [], truncated: false }))}
          readPreview={vi.fn(async () => ({
            path: "docs/README.md",
            kind: "markdown" as const,
            sizeBytes: 30,
            truncated: false,
            content: "# Intro\n\ntext\n\n## Target\n",
          }))}
          openRequest={{ path: "docs/README.md", requestId: 1, line: 5 }}
        />,
      );

      const target = await screen.findByRole("heading", { name: "Target" });
      await waitFor(() => expect(scrollTargets.at(-1)).toBe(target));
      expect(target).toHaveAttribute("data-source-line", "5");
    } finally {
      if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    }
  });

  it("reports when a requested line is outside a truncated preview", async () => {
    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={vi.fn(async () => ({ path: ".", entries: [], truncated: false }))}
        readPreview={vi.fn(async () => ({
          path: "src/large.txt",
          kind: "text" as const,
          sizeBytes: 20,
          truncated: true,
          content: "first\nsecond",
        }))}
        openRequest={{ path: "src/large.txt", requestId: 1, line: 5 }}
      />,
    );

    expect(await screen.findByText("目标行超出了当前截断预览。")).toBeInTheDocument();
  });

  it("previews a requested file even when its parent cannot be listed", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => {
      if (path === "old") {
        throw new Error("EIDOS_RUNTIME_ERROR:WORKSPACE_BOUNDARY_VIOLATION");
      }
      return {
        path,
        entries: [{ name: "current.ts", relativePath: "current.ts", kind: "file" as const, sizeBytes: 12 }],
        truncated: false,
      };
    });
    const readPreview = vi.fn(async () => ({
      path: "old/present.ts",
      kind: "code" as const,
      sizeBytes: 12,
      truncated: false,
      content: "const present = true;",
      language: "typescript",
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "old/present.ts", requestId: 3 }}
      />,
    );

    await waitFor(() => expect(readPreview).toHaveBeenCalledWith("session-a", "old/present.ts"));
    expect(listDirectory).not.toHaveBeenCalledWith("session-a", "old");
    expect(await screen.findByRole("tab", { name: "old/present.ts" })).toBeInTheDocument();
  });

  it("rejects an absolute requested path before requesting its preview", async () => {
    const listDirectory = vi.fn(async () => ({ path: ".", entries: [], truncated: false }));
    const readPreview = vi.fn(async () => {
      throw new Error("absolute path must not be previewed");
    });

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "/Users/xielei/Documents/test1/code-test/package.json", requestId: 4 }}
      />,
    );

    expect(await screen.findByText("文件路径无效。请从当前文件树重新选择。"))
      .toBeInTheDocument();
    expect(readPreview).not.toHaveBeenCalled();
  });

  it("shows safe guidance when a current file disappears before preview", async () => {
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [{ name: "gone.ts", relativePath: "gone.ts", kind: "file" as const, sizeBytes: 12 }],
      truncated: false,
    }));
    const readPreview = vi.fn(async () => {
      throw new Error("EIDOS_RUNTIME_ERROR:WORKSPACE_FILE_NOT_FOUND");
    });

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    fireEvent.click(await screen.findByText("gone.ts"));
    expect(await screen.findByText("文件不存在或已被移除。请从当前文件树重新选择。"))
      .toBeInTheDocument();
  });

  it("renders unified folder Select inside the tree pane when multiple roots exist and hides it for a single root", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, _path: string, workspaceRoot?: string) => ({
      path: ".",
      entries: [{
        name: workspaceRoot === "/second" ? "second-file.txt" : "first-file.txt",
        relativePath: workspaceRoot === "/second" ? "second-file.txt" : "first-file.txt",
        kind: "file" as const,
        sizeBytes: 10,
      }],
      truncated: false,
    }));

    const single = render(
      <WorkspaceExplorer
        sessionId="session-a"
        roots={[{ id: "first", path: "/first", repositoryRoot: "/first" }]}
        listDirectory={listDirectory}
      />,
    );
    expect(screen.queryByRole("combobox", { name: "选择项目文件夹" })).not.toBeInTheDocument();
    expect(screen.queryByText(/^文件夹$/)).not.toBeInTheDocument();
    expect(await screen.findByText("first-file.txt")).toBeInTheDocument();
    single.unmount();

    const multi = render(
      <WorkspaceExplorer
        sessionId="session-a"
        roots={[
          { id: "root-1", path: "/projects/agentic-kit", repositoryRoot: "/projects/agentic-kit" },
          { id: "root-2", path: "/second", repositoryRoot: "/second", shared: true },
        ]}
        listDirectory={listDirectory}
      />,
    );
    const select = screen.getByRole("combobox", { name: "选择项目文件夹" }) as HTMLSelectElement;
    expect(select).toBeInTheDocument();
    expect(select).toHaveAttribute("name", "workspace-root");
    expect(select.value).toBe("root-1");
    expect(select.querySelector("button[data-eidos-select-slot='true'] selectedcontent")).toBeInTheDocument();
    expect(screen.queryByText(/^文件夹$/)).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "agentic-kit" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "second · 共享" })).toBeInTheDocument();
    expect(await screen.findByText("first-file.txt")).toBeInTheDocument();

    fireEvent.change(select, { target: { value: "root-2" } });

    expect(await screen.findByText("second-file.txt")).toBeInTheDocument();
    expect((screen.getByRole("combobox", { name: "选择项目文件夹" }) as HTMLSelectElement).value).toBe("root-2");
    multi.unmount();
  });

  it("lazily loads ancestors, expands, selects, and scrolls to a deeply nested openRequest file", async () => {
    const manyEntries = Array.from({ length: 30 }, (_, index) => ({
      name: `item-${String(index).padStart(2, "0")}.ts`,
      relativePath: `desktop/renderer/src/components/item-${String(index).padStart(2, "0")}.ts`,
      kind: "file" as const,
      sizeBytes: 10,
    }));
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => {
      switch (path) {
        case ".":
          return {
            path: ".",
            entries: [{ name: "desktop", relativePath: "desktop", kind: "directory" as const }],
            truncated: false,
          };
        case "desktop":
          return {
            path: "desktop",
            entries: [{ name: "renderer", relativePath: "desktop/renderer", kind: "directory" as const }],
            truncated: false,
          };
        case "desktop/renderer":
          return {
            path: "desktop/renderer",
            entries: [{ name: "src", relativePath: "desktop/renderer/src", kind: "directory" as const }],
            truncated: false,
          };
        case "desktop/renderer/src":
          return {
            path: "desktop/renderer/src",
            entries: [{ name: "components", relativePath: "desktop/renderer/src/components", kind: "directory" as const }],
            truncated: false,
          };
        case "desktop/renderer/src/components":
          return {
            path: "desktop/renderer/src/components",
            entries: [
              ...manyEntries,
              { name: "picker.html", relativePath: "desktop/renderer/src/components/picker.html", kind: "file" as const, sizeBytes: 24 },
            ],
            truncated: false,
          };
        default:
          return { path, entries: [], truncated: false };
      }
    });
    const readPreview = vi.fn(async (_sessionId: string, path: string) => ({
      path,
      kind: "html" as const,
      sizeBytes: 24,
      truncated: false,
      content: "<div>picker</div>",
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "desktop/renderer/src/components/picker.html", requestId: 1 }}
      />,
    );

    const tree = await screen.findByRole("tree", { name: "Workspace 文件树" });
    await waitFor(() => {
      const targetName = within(tree).getByText("picker.html");
      expect(targetName.closest(".workspace-tree-row")).toHaveClass("is-selected");
    });
    expect(listDirectory.mock.calls.map((call) => call[1])).toEqual([
      ".",
      "desktop",
      "desktop/renderer",
      "desktop/renderer/src",
      "desktop/renderer/src/components",
    ]);
    for (const folder of ["desktop", "renderer", "src", "components"]) {
      const button = screen.queryByRole("button", { name: `收起 ${folder}` });
      if (button) {
        expect(button).toHaveAttribute("data-open", "true");
      }
    }
  });

  it("follows preview tab switches and tab closing in the file tree", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => {
      if (path === ".") {
        return {
          path: ".",
          entries: [
            { name: "alpha", relativePath: "alpha", kind: "directory" as const },
            { name: "beta", relativePath: "beta", kind: "directory" as const },
          ],
          truncated: false,
        };
      }
      if (path === "alpha") {
        return {
          path: "alpha",
          entries: [{ name: "a.ts", relativePath: "alpha/a.ts", kind: "file" as const, sizeBytes: 10 }],
          truncated: false,
        };
      }
      return {
        path: "beta",
        entries: [{ name: "b.ts", relativePath: "beta/b.ts", kind: "file" as const, sizeBytes: 10 }],
        truncated: false,
      };
    });
    const readPreview = vi.fn(async (_sessionId: string, path: string) => ({
      path,
      kind: "code" as const,
      sizeBytes: 10,
      truncated: false,
      content: `// ${path}`,
      language: "typescript",
    }));

    const { rerender } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "alpha/a.ts", requestId: 1 }}
      />,
    );

    const tree = await screen.findByRole("tree", { name: "Workspace 文件树" });
    await waitFor(() => {
      expect(within(tree).getByText("a.ts").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });

    rerender(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "beta/b.ts", requestId: 2 }}
      />,
    );

    await waitFor(() => {
      expect(within(tree).getByText("b.ts").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });
    expect(within(tree).getByText("a.ts").closest(".workspace-tree-row")).not.toHaveClass("is-selected");

    // Collapse alpha manually before switching back to a.ts tab
    fireEvent.click(screen.getByRole("button", { name: "收起 alpha" }));
    expect(within(tree).queryByText("a.ts")).not.toBeInTheDocument();

    // Switch preview tab back to alpha/a.ts -> re-expands alpha and selects a.ts
    fireEvent.click(screen.getByRole("tab", { name: "alpha/a.ts" }));
    await waitFor(() => {
      expect(within(tree).getByText("a.ts").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });

    // Collapse beta manually and close active a.ts tab -> beta/b.ts becomes active and re-expands
    fireEvent.click(screen.getByRole("button", { name: "收起 beta" }));
    expect(within(tree).queryByText("b.ts")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts" }));
    await waitFor(() => {
      expect(within(tree).getByText("b.ts").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });
  });

  it("does not fight manual folder collapse and re-reveals when clicking the active tab", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => (
      path === "."
        ? { path: ".", entries: [{ name: "docs", relativePath: "docs", kind: "directory" as const }], truncated: false }
        : { path: "docs", entries: [{ name: "guide.md", relativePath: "docs/guide.md", kind: "file" as const, sizeBytes: 12 }], truncated: false }
    ));
    const readPreview = vi.fn(async () => ({
      path: "docs/guide.md",
      kind: "markdown" as const,
      sizeBytes: 12,
      truncated: false,
      content: "# Guide\n",
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "docs/guide.md", requestId: 1 }}
      />,
    );

    const tree = await screen.findByRole("tree", { name: "Workspace 文件树" });
    await waitFor(() => {
      expect(within(tree).getByText("guide.md").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });

    fireEvent.click(screen.getByRole("button", { name: "收起 docs" }));
    expect(screen.getByRole("button", { name: "展开 docs" })).toHaveAttribute("data-open", "false");
    expect(within(tree).queryByText("guide.md")).not.toBeInTheDocument();

    // Clicking the already active preview tab re-reveals it in the tree
    fireEvent.click(screen.getByRole("tab", { name: "docs/guide.md" }));
    await waitFor(() => {
      expect(within(tree).getByText("guide.md").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });
    expect(screen.getByRole("button", { name: "收起 docs" })).toHaveAttribute("data-open", "true");
  });

  it("switches to the target root and reveals nested files for multi-root openRequest", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string, workspaceRoot?: string) => {
      if (workspaceRoot === "/second") {
        if (path === ".") {
          return { path: ".", entries: [{ name: "packages", relativePath: "packages", kind: "directory" as const }], truncated: false };
        }
        return {
          path: "packages",
          entries: [{ name: "app.ts", relativePath: "packages/app.ts", kind: "file" as const, sizeBytes: 12 }],
          truncated: false,
        };
      }
      return {
        path: ".",
        entries: [{ name: "first-file.txt", relativePath: "first-file.txt", kind: "file" as const, sizeBytes: 10 }],
        truncated: false,
      };
    });
    const readPreview = vi.fn(async () => ({
      path: "packages/app.ts",
      kind: "code" as const,
      sizeBytes: 12,
      truncated: false,
      content: "export const app = 1;",
      language: "typescript",
    }));

    render(
      <WorkspaceExplorer
        sessionId="session-a"
        roots={[
          { id: "root-1", path: "/first", repositoryRoot: "/first" },
          { id: "root-2", path: "/second", repositoryRoot: "/second", shared: true },
        ]}
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "packages/app.ts", rootId: "root-2", requestId: 1 }}
      />,
    );

    expect((screen.getByRole("combobox", { name: "选择项目文件夹" }) as HTMLSelectElement).value).toBe("root-2");
    const tree = await screen.findByRole("tree", { name: "Workspace 文件树" });
    await waitFor(() => {
      expect(within(tree).getByText("app.ts").closest(".workspace-tree-row")).toHaveClass("is-selected");
    });
  });

  it("keeps file preview working when listing an ancestor directory fails during reveal", async () => {
    const listDirectory = vi.fn(async (_sessionId: string, path: string) => {
      if (path === ".") {
        return {
          path: ".",
          entries: [{ name: "restricted", relativePath: "restricted", kind: "directory" as const }],
          truncated: false,
        };
      }
      throw new Error("permission denied");
    });
    const readPreview = vi.fn(async () => ({
      path: "restricted/secret.ts",
      kind: "code" as const,
      sizeBytes: 12,
      truncated: false,
      content: "export const ok = true;",
      language: "typescript",
    }));

    const { container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        listDirectory={listDirectory}
        readPreview={readPreview}
        openRequest={{ path: "restricted/secret.ts", requestId: 1 }}
      />,
    );

    await waitFor(() => expect(container.querySelector(".workspace-code-preview"))
      .toHaveTextContent("export const ok = true;"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("omits second tab bar in externalTabs mode and renders subbar with diff toggle, open menu, and collapsible right file drawer", async () => {
    const onOpenFileTab = vi.fn();
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [
        { name: "test_p1.py", relativePath: "test_p1.py", kind: "file" as const, sizeBytes: 42 },
        { name: "README.md", relativePath: "README.md", kind: "file" as const, sizeBytes: 18 },
      ],
      truncated: false,
    }));
    const readPreview = vi.fn(async (_sid: string, path: string) => ({
      path,
      kind: "code" as const,
      sizeBytes: 42,
      truncated: false,
      content: "TIMEOUT = 5\n",
      language: "python",
    }));
    const readFileDiff = vi.fn(async () => ({
      scope: "head" as const,
      compareRef: null,
      baseCommit: null,
      head: "abc",
      dirty: true,
      changedFiles: ["test_p1.py"],
      unifiedDiff: "diff --git a/test_p1.py b/test_p1.py\n--- a/test_p1.py\n+++ b/test_p1.py\n@@ -1 +1 @@\n-TIMEOUT = 3\n+TIMEOUT = 5\n",
      diffHash: "h1",
      truncated: false,
      additions: 1,
      deletions: 1,
      statsIncomplete: false,
      fileStats: [{ path: "test_p1.py", additions: 1, deletions: 1, status: "modified" as const }],
      observedAt: 1,
    }));

    const { container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        layout="expanded"
        externalTabs
        activeFilePath="test_p1.py"
        onOpenFileTab={onOpenFileTab}
        gitFileStats={[{ path: "test_p1.py", additions: 1, deletions: 1, status: "modified" }]}
        readFileDiff={readFileDiff}
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    await waitFor(() => expect(container.querySelector(".workspace-code-preview")).toBeInTheDocument());
    expect(container.querySelector(".workspace-preview-bar")).not.toBeInTheDocument();
    expect(container.querySelector(".workspace-file-subbar")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /查找/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^引用$/ })).not.toBeInTheDocument();

    // Toggle inline diff with stable gutter sign column
    const diffBtn = screen.getByRole("button", { name: "显示更改" });
    fireEvent.click(diffBtn);
    await waitFor(() => expect(readFileDiff).toHaveBeenCalledWith("session-a", "test_p1.py", undefined));
    expect(screen.getByRole("button", { name: "隐藏更改" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(container.querySelector(".preview-line--del")).toHaveTextContent("TIMEOUT = 3"));
    expect(container.querySelector(".preview-line--add")).toHaveTextContent("TIMEOUT = 5");
    expect(container.querySelector(".preview-line-sign")).toBeInTheDocument();

    // Toggle right file list drawer closed and reopened
    const toggleDrawer = screen.getByRole("button", { name: "隐藏文件列表" });
    fireEvent.click(toggleDrawer);
    expect(container.querySelector(".workspace-explorer")).toHaveClass("workspace-explorer--tree-collapsed");
    fireEvent.click(screen.getByRole("button", { name: "打开文件列表" }));
    expect(container.querySelector(".workspace-explorer")).not.toHaveClass("workspace-explorer--tree-collapsed");

    // Switch to "已更改" tab in tree and click changed file
    fireEvent.click(screen.getByRole("tab", { name: /已更改/ }));
    const changedList = screen.getByRole("list", { name: "已更改文件" });
    const changedItem = within(changedList).getByRole("button", { name: /test_p1\.py/ });
    fireEvent.click(changedItem);
    expect(onOpenFileTab).toHaveBeenCalledWith("test_p1.py", undefined);
  });

  it("slides the file list out as a right drawer in unified side mode without a top-bottom splitter", async () => {
    const onOpenFileTab = vi.fn();
    const listDirectory = vi.fn(async () => ({
      path: ".",
      entries: [
        { name: "AGENTS.md", relativePath: "AGENTS.md", kind: "file" as const, sizeBytes: 24 },
      ],
      truncated: false,
    }));
    const readPreview = vi.fn(async (_sid: string, path: string) => ({
      path,
      kind: "text" as const,
      sizeBytes: 24,
      truncated: false,
      content: "hello\n",
    }));

    const { container } = render(
      <WorkspaceExplorer
        sessionId="session-a"
        layout="side"
        externalTabs
        onOpenFileTab={onOpenFileTab}
        listDirectory={listDirectory}
        readPreview={readPreview}
      />,
    );

    const explorer = container.querySelector(".workspace-explorer")!;
    expect(explorer).toHaveClass("workspace-explorer--side", "workspace-explorer--unified", "workspace-explorer--drawer");
    expect(explorer).not.toHaveClass("workspace-explorer--tree-collapsed");
    // No top-bottom splitter in unified side drawer mode
    expect(screen.queryByRole("separator", { name: "调整文件树大小" })).not.toBeInTheDocument();

    // Selecting a file from the drawer opens it and slides the drawer closed
    const row = await screen.findByText("AGENTS.md");
    fireEvent.click(row);
    expect(onOpenFileTab).toHaveBeenCalledWith("AGENTS.md", undefined);
    expect(explorer).toHaveClass("workspace-explorer--tree-collapsed");

    // Reopen drawer with folder toggle and dismiss via backdrop click
    fireEvent.click(screen.getByRole("button", { name: "打开文件列表" }));
    expect(explorer).not.toHaveClass("workspace-explorer--tree-collapsed");
    fireEvent.click(container.querySelector(".workspace-tree-backdrop")!);
    expect(explorer).toHaveClass("workspace-explorer--tree-collapsed");

    // Reopen drawer and dismiss with Escape inside the drawer
    fireEvent.click(screen.getByRole("button", { name: "打开文件列表" }));
    expect(explorer).not.toHaveClass("workspace-explorer--tree-collapsed");
    fireEvent.keyDown(container.querySelector(".workspace-tree-pane")!, { key: "Escape" });
    expect(explorer).toHaveClass("workspace-explorer--tree-collapsed");
  });
});
