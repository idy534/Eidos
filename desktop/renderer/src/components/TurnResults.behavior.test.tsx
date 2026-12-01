import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Item, Run } from "../contracts.js";
import { ArtifactProvider } from "./ArtifactContext.js";
import {
  collectOutputArtifacts,
  mergeOutputArtifacts,
  OutputContent,
  projectTurnResults,
  TurnResults,
  useCompleteSessionItems,
} from "./TurnResults.js";

const diffFixtures = JSON.parse(readFileSync(
  "protocol/fixtures/text-diffs-v1.json", "utf8",
)) as Array<{
  name: string;
  displayDiff: string;
  files: Array<{ path: string; additions: number; deletions: number; deleted: boolean }>;
}>;

const run: Run = {
  id: "run-results",
  sessionId: "session-results",
  status: "succeeded",
  modelId: "deepseek-v4-flash",
  modelStepCount: 1,
  createdAt: 1,
  updatedAt: 2,
};

const declarationProvenance = {
  kind: "builtin" as const,
  sourceId: "eidos.declare-outputs",
  sourceVersion: "1",
  contentHash: "a".repeat(64),
};

interface DeclaredOutputInput {
  path: string;
  title?: string;
  sizeBytes?: number;
  version?: string;
}

function diff(path: string, oldValue = "old", newValue = "new"): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    `-${oldValue}`,
    `+${newValue}`,
    "",
  ].join("\n");
}

function changeItem(
  id: string,
  path: string,
  overrides: Partial<NonNullable<Item["toolCall"]>> = {},
): Item {
  return {
    id,
    sessionId: run.sessionId,
    runId: run.id,
    ordinal: Number(id.replace(/\D/g, "")) || 1,
    kind: "file_change",
    status: "completed",
    createdAt: 1,
    toolCall: {
      id: `tool-${id}`,
      itemId: id,
      modelStepIndex: 1,
      batchOrder: 0,
      providerCallId: `provider-${id}`,
      toolName: "apply_patch",
      status: "completed",
      startedAt: 1,
      completedAt: 2,
      changeDiff: diff(path),
      ...overrides,
    },
  };
}

function declaredItem(
  id: string,
  outputs: DeclaredOutputInput[],
  overrides: Partial<NonNullable<Item["toolCall"]>> = {},
): Item {
  return changeItem(id, outputs[0]?.path ?? "output.bin", {
    toolName: "declare_outputs",
    changeDiff: "",
    provenance: declarationProvenance,
    resultJson: JSON.stringify({
      outcome: "success",
      code: "ok",
      data: {
        executionRoot: "/workspace",
        outputs: outputs.map(({ path, title, sizeBytes = 1, version = "a".repeat(64) }) => ({
          path,
          sizeBytes,
          version,
          ...(title === undefined ? {} : { title }),
        })),
      },
      sideEffectsMayExist: false,
      reconciliationRequired: false,
    }),
    ...overrides,
  });
}

afterEach(() => cleanup());

function PaginatedOutput({ items }: { items: Item[] }) {
  const result = useCompleteSessionItems("session-results", items, "older-cursor");
  return <OutputContent artifacts={collectOutputArtifacts(result.items)} loading={result.loading} error={result.error} />;
}

describe("TurnResults", () => {
  it.each(diffFixtures)("counts persisted Runtime display patches: $name", ({ displayDiff, files }) => {
    const item = changeItem("item-1", files[0]!.path, {
      changeDiff: displayDiff,
      resultJson: JSON.stringify({ outcome: "success", code: "ok", data: {
        changes: files.map(({ path, deleted }) => ({ path, kind: deleted ? "delete" : "update" })),
      } }),
    });
    const projection = projectTurnResults([item], run.id);
    expect(projection.statsKnown).toBe(true);
    expect(projection.textChanges).toEqual([...files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => ({
      ...file, runId: run.id, itemId: item.id, state: "committed",
    })));
    const additions = files.reduce((total, file) => total + file.additions, 0);
    const deletions = files.reduce((total, file) => total + file.deletions, 0);
    const { container } = render(<TurnResults run={run} items={[item]} />);
    expect(container.querySelector(".turn-result-card__title ins")).toHaveTextContent(`+${additions}`);
    expect(container.querySelector(".turn-result-card__title del")).toHaveTextContent(`-${deletions}`);
    expect(screen.queryByText("行数未完整统计")).not.toBeInTheDocument();
  });

  it("opens image artifacts in a fullscreen preview and HTML artifacts in the browser", async () => {
    const openFile = vi.fn();
    const openBrowser = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      value: {
        onNotification: vi.fn().mockReturnValue(vi.fn()),
        prepareWorkspacePreview: vi.fn().mockImplementation(async (_sessionId: string, path: string) => `eidos-preview://preview/${path}`),
        releaseWorkspacePreview: vi.fn().mockResolvedValue(undefined),
        readWorkspaceFilePreview: vi.fn().mockImplementation(async (_sessionId: string, path: string) => ({
          path,
          kind: path === "diagram.png" ? "image" : "html",
          sizeBytes: 20,
          truncated: false,
          version: "a".repeat(64),
          ...(path === "page.html" ? { content: "<title>产品预览</title>" } : {}),
        })),
      },
    });
    const items = [
      declaredItem("item-1", [{ path: "diagram.png" }]),
      declaredItem("item-2", [{ path: "page.html" }]),
    ];

    try {
      render(
        <ArtifactProvider
          value={{
            sessionId: run.sessionId,
            executionRoot: "/workspace",
            openFile,
            openBrowser,
          }}
        >
          <TurnResults run={run} items={items} />
        </ArtifactProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "打开 diagram.png" }));
      expect(await screen.findByRole("dialog", { name: "diagram.png 图片预览" })).toBeInTheDocument();
      expect(openFile).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "关闭图片预览" }));

      fireEvent.click(screen.getAllByRole("button", { name: "打开方式" })[0]!);
      fireEvent.click(screen.getByRole("menuitem", { name: "内置预览" }));
      expect(await screen.findByRole("dialog", { name: "diagram.png 图片预览" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "关闭图片预览" }));

      fireEvent.click(screen.getByRole("button", { name: "展开其余 1 个产物" }));
      const htmlButton = await screen.findByRole("button", { name: "打开 page.html" });
      fireEvent.click(htmlButton);
      await waitFor(() => expect(openBrowser).toHaveBeenCalledWith("eidos-preview://preview/page.html"));
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }
  });

  it("shows top warning toast instead of session card note when artifact has changed after declaration", async () => {
    const openFile = vi.fn();
    const showToast = vi.fn();
    const declaredVersion = "a".repeat(64);
    const updatedVersion = "b".repeat(64);
    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      value: {
        readWorkspaceFilePreview: vi.fn().mockResolvedValue({
          path: "notes.txt",
          kind: "text",
          sizeBytes: 50,
          truncated: false,
          version: updatedVersion,
        }),
      },
    });
    const items = [declaredItem("item-1", [{ path: "notes.txt", version: declaredVersion }])];

    try {
      const { container } = render(
        <ArtifactProvider
          value={{
            sessionId: run.sessionId,
            executionRoot: "/workspace",
            openFile,
            openBrowser: vi.fn(),
            showToast,
          }}
        >
          <TurnResults run={run} items={items} />
        </ArtifactProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "打开 notes.txt" }));
      await waitFor(() => expect(openFile).toHaveBeenCalledWith("notes.txt"));
      expect(showToast).toHaveBeenCalledWith("文件已在声明后变化，打开的是当前版本。", "warning");
      expect(screen.queryByText("文件已在声明后变化，打开的是当前版本。")).not.toBeInTheDocument();
      expect(container.querySelector(".turn-result-card__note")).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }
  });

  it("shows repeated-edit counts without a cumulative label", () => {
    const items = [
      changeItem("item-1", "src/index.ts"),
      changeItem("item-2", "src/index.ts", { changeDiff: diff("src/index.ts", "new", "newer") }),
    ];
    const { container } = render(<TurnResults run={run} items={items} />);
    expect(container.querySelector(".turn-result-card__title ins")).toHaveTextContent("+1");
    expect(container.querySelector(".turn-result-card__title del")).toHaveTextContent("-1");
    expect(screen.queryByText("累计")).not.toBeInTheDocument();
    expect(container.querySelector(".turn-result__stats")).toHaveAttribute(
      "title", "本轮开始到结束的净变化。",
    );
  });

  it("keeps repeated paths honest and exposes persisted artifacts", () => {
    const items = [
      changeItem("item-1", "src/index.ts"),
      changeItem("item-2", "src/index.ts", { changeDiff: diff("src/index.ts", "new", "newer") }),
      declaredItem("item-3", [
        { path: "docs/report.docx" },
        { path: "index.html" },
      ], { changeDiff: diff("index.html") }),
      changeItem("item-4", "gone.txt", {
        changeDiff: "",
        resultJson: JSON.stringify({ data: { deleted: ["gone.txt"] } }),
      }),
    ];

    const projection = projectTurnResults(items, run.id);

    expect(projection.textChanges.map((change) => change.path)).toEqual(["gone.txt", "index.html", "src/index.ts"]);
    expect(projection.statsKnown).toBe(false);
    expect(projection.textChanges.find((change) => change.path === "src/index.ts")).toMatchObject({
      additions: 1,
      deletions: 1,
    });
    expect(projection.artifacts).toMatchObject([
      { path: "docs/report.docx", kind: "document", itemId: "item-3" },
      { path: "index.html", kind: "html", itemId: "item-3" },
    ]);
  });

  it("shows the compact multi-file card and routes review to its run and file", () => {
    const openReview = vi.fn();
    const items = [
      changeItem("item-1", "src/a.ts"),
      changeItem("item-2", "src/b.ts"),
      changeItem("item-3", "src/c.ts"),
      changeItem("item-4", "src/d.ts"),
    ];

    render(
      <ArtifactProvider
        value={{
          sessionId: run.sessionId,
          executionRoot: "/workspace",
          openFile: vi.fn(),
          openBrowser: vi.fn(),
          openReview,
        }}
      >
        <TurnResults run={run} items={items} />
      </ArtifactProvider>,
    );

    expect(screen.getByText("已编辑 4 个文件")).toBeInTheDocument();
    expect(screen.getByText("再显示 1 个文件")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "审核 src/d.ts" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销" })).toBeDisabled();

    fireEvent.click(screen.getByText("再显示 1 个文件"));
    fireEvent.click(screen.getByRole("button", { name: "审核 src/d.ts" }));
    expect(openReview).toHaveBeenCalledWith({ runId: run.id, path: "src/d.ts", itemId: "item-4" });

    fireEvent.click(screen.getByRole("button", { name: "审核" }));
    expect(openReview).toHaveBeenLastCalledWith({ runId: run.id });

    fireEvent.click(screen.getByRole("button", { name: "已编辑 4 个文件" }));
    expect(openReview).toHaveBeenLastCalledWith({ runId: run.id });
  });

  it("shows the single-file card with single card styling and routes review to its run and file", () => {
    const openReview = vi.fn();
    const items = [changeItem("item-1", "src/single.ts")];

    const { container } = render(
      <ArtifactProvider
        value={{
          sessionId: run.sessionId,
          executionRoot: "/workspace",
          openFile: vi.fn(),
          openBrowser: vi.fn(),
          openReview,
        }}
      >
        <TurnResults run={run} items={items} />
      </ArtifactProvider>,
    );

    const card = container.querySelector(".turn-result-card--single");
    expect(card).toBeInTheDocument();
    expect(screen.getByText("已编辑 single.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "已编辑 single.ts" }));
    expect(openReview).toHaveBeenCalledWith({ runId: run.id, path: "src/single.ts", itemId: "item-1" });
  });

  it("puts artifacts before text changes and uses the controlled DOCX opener", async () => {
    const openFile = vi.fn();
    const openExternal = vi.fn();
    const item = declaredItem("item-1", [
      { path: "docs/report.docx" },
      { path: "index.html" },
    ], { changeDiff: diff("index.html") });

    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      value: {
        readWorkspaceFilePreview: vi.fn().mockResolvedValue({
          path: "docs/report.docx",
          kind: "unavailable",
          sizeBytes: 1,
          truncated: false,
          version: "a".repeat(64),
          reason: "unsupported",
        }),
      },
    });

    try {
      render(
        <ArtifactProvider
          value={{
            sessionId: run.sessionId,
            executionRoot: "/workspace",
            openFile,
            openBrowser: vi.fn(),
            openExternal,
          }}
        >
          <TurnResults run={run} items={[item]} />
        </ArtifactProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "打开 report.docx" }));
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith("docs/report.docx"));
      expect(screen.getByText("DOCX")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "打开 index.html" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "展开其余 1 个产物" }));
      expect(screen.getByText("HTML")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "审核 index.html" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "打开 index.html" })).toBeInTheDocument();
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }
  });

  it("shows '在 Finder 中显示' in open options and calls showInFinder", async () => {
    const openFile = vi.fn();
    const openExternal = vi.fn();
    const showInFinder = vi.fn();
    const items = [
      declaredItem("item-1", [
        { path: "docs/slides.pptx" },
        { path: "images/logo.png" },
      ]),
    ];

    render(
      <ArtifactProvider
        value={{
          sessionId: run.sessionId,
          executionRoot: "/workspace",
          openFile,
          openBrowser: vi.fn(),
          openExternal,
          showInFinder,
        }}
      >
        <TurnResults run={run} items={items} />
      </ArtifactProvider>,
    );

    // Office artifact (slides.pptx): only external and finder options, no preview
    const dropdowns = screen.getAllByRole("button", { name: "打开方式" });
    fireEvent.click(dropdowns[0]!);
    expect(screen.getByRole("menuitem", { name: "系统应用打开" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "在 Finder 中显示" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "内置预览" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "打开文件" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "在 Finder 中显示" }));
    await waitFor(() => expect(showInFinder).toHaveBeenCalledWith("docs/slides.pptx"));

    // Normal artifact (logo.png): preview, external and finder options
    fireEvent.click(screen.getByRole("button", { name: "展开其余 1 个产物" }));
    const expandedDropdowns = screen.getAllByRole("button", { name: "打开方式" });
    fireEvent.click(expandedDropdowns[1]!);
    expect(screen.getByRole("menuitem", { name: "内置预览" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "系统应用打开" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "在 Finder 中显示" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "在 Finder 中显示" }));
    await waitFor(() => expect(showInFinder).toHaveBeenCalledWith("images/logo.png"));
  });

  it("handles showInFinder errors gracefully", async () => {
    const showInFinder = vi.fn().mockRejectedValue(new Error("文件已删除"));
    const items = [
      declaredItem("item-1", [{ path: "missing.docx" }]),
    ];

    render(
      <ArtifactProvider
        value={{
          sessionId: run.sessionId,
          executionRoot: "/workspace",
          openFile: vi.fn(),
          openBrowser: vi.fn(),
          openExternal: vi.fn(),
          showInFinder,
        }}
      >
        <TurnResults run={run} items={items} />
      </ArtifactProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开方式" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在 Finder 中显示" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("无法在 Finder 中显示文件。文件已删除");
    });
  });

  it("keeps the latest declaration and preserves omitted output history", () => {
    const first = declaredItem("item-1", [
      { path: "report.pdf", title: "Draft" },
      { path: "old.png" },
    ]);
    const latest = declaredItem("item-2", [{ path: "report.pdf", title: "Final" }]);

    expect(collectOutputArtifacts([first, latest])).toMatchObject([
      { path: "report.pdf", itemId: "item-2", title: "Final" },
      { path: "old.png", itemId: "item-1" },
    ]);
  });

  it("pages older Session items before building the environment output list", async () => {
    const readSession = vi.fn().mockResolvedValue({
      items: [declaredItem("item-9", [{ path: "old.pdf" }])],
      previousItemId: undefined,
    });
    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", { configurable: true, value: { readSession } });

    try {
      render(<PaginatedOutput items={[declaredItem("item-10", [{ path: "current.pdf" }])]} />);
      await waitFor(() => expect(screen.getByRole("button", { name: "打开 old.pdf" })).toBeInTheDocument());
      expect(readSession).toHaveBeenCalledWith("session-results", { itemLimit: 200, beforeItemId: "older-cursor" });
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }
  });

  it("projects only successful builtin declarations and classifies every supported format", () => {
    const valid = declaredItem("item-valid", [
      { path: "report.DOCX" },
      { path: "slides.pptx" },
      { path: "data.XLSM" },
      { path: "table.tsv" },
      { path: "notes.md" },
    ]);
    const legacy = changeItem("item-legacy", "legacy.pptx", {
      changeDiff: "",
      resultJson: JSON.stringify({ data: { created: ["legacy.pptx"] } }),
    });
    const wrongSource = declaredItem("item-wrong-source", [{ path: "wrong.pdf" }], {
      provenance: { ...declarationProvenance, sourceId: "other-tool" },
    });
    const failed = declaredItem("item-failed", [{ path: "failed.xlsx" }]);
    failed.status = "failed";

    expect(projectTurnResults([valid, legacy, wrongSource, failed], run.id).artifacts).toMatchObject([
      { path: "data.XLSM", kind: "spreadsheet" },
      { path: "notes.md", kind: "file" },
      { path: "report.DOCX", kind: "document" },
      { path: "slides.pptx", kind: "presentation" },
      { path: "table.tsv", kind: "spreadsheet" },
    ]);
  });

  it("rejects the whole declaration batch when one output is malformed", () => {
    const invalid = declaredItem("item-invalid", [{ path: "report.md" }], {
      resultJson: JSON.stringify({
        outcome: "success",
        code: "ok",
        data: {
          executionRoot: "/workspace",
          outputs: [
            { path: "report.md", sizeBytes: 1, version: "a".repeat(64) },
            { path: "broken.md", sizeBytes: 1, version: "not-a-version" },
          ],
        },
        sideEffectsMayExist: false,
        reconciliationRequired: false,
      }),
    });

    expect(collectOutputArtifacts([invalid])).toEqual([]);
  });

  it("collapses artifacts beyond threshold of 1 and expands once on user action without collapse button", () => {
    const item = declaredItem("item-many", [
      { path: "artifacts/a.txt" },
      { path: "artifacts/b.txt" },
      { path: "artifacts/c.txt" },
    ]);

    render(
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
        <TurnResults run={run} items={[item]} />
      </ArtifactProvider>,
    );

    // Initial state: only first 1 artifact is visible
    expect(screen.getByRole("button", { name: "打开 a.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开 b.txt" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开 c.txt" })).not.toBeInTheDocument();

    const expandButton = screen.getByRole("button", { name: "展开其余 2 个产物" });
    expect(expandButton).toBeInTheDocument();

    // Click to expand: all 3 artifacts should now be visible and expand button is removed
    fireEvent.click(expandButton);
    expect(screen.getByRole("button", { name: "打开 a.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开 b.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开 c.txt" })).toBeInTheDocument();

    // The expand/collapse button is now completely removed (no collapse button)
    expect(screen.queryByRole("button", { name: /展开|收起/ })).not.toBeInTheDocument();
  });

  it("renders custom title on first line and file type with name on second line", () => {
    const item = declaredItem("item-titles", [
      { path: "hooks.json", title: "hooks.json — 用户级 Hook 注册片段" },
      { path: "standalone.json" },
    ]);

    render(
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
        <TurnResults run={run} items={[item]} />
      </ArtifactProvider>,
    );

    // Card 1: custom title on first line, type and filename on second line
    expect(screen.getByText("hooks.json — 用户级 Hook 注册片段")).toBeInTheDocument();
    expect(screen.getByText("JSON · hooks.json")).toBeInTheDocument();

    // Expand to see card 2
    fireEvent.click(screen.getByRole("button", { name: "展开其余 1 个产物" }));
    expect(screen.getByText("standalone.json")).toBeInTheDocument();
    expect(screen.getByText("JSON")).toBeInTheDocument();
  });

  it("does not render collapse button when artifact count is 1", () => {
    const item = declaredItem("item-one", [
      { path: "artifacts/1.txt" },
    ]);

    render(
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
        <TurnResults run={run} items={[item]} />
      </ArtifactProvider>,
    );

    expect(screen.getByRole("button", { name: "打开 1.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /展开|收起/ })).not.toBeInTheDocument();
  });

  it("merges backend declaredOutputs summaries with live session items and skips eager pagination when disabled", async () => {
    const readSession = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", { configurable: true, value: { readSession } });

    function LazyOutput() {
      const result = useCompleteSessionItems("session-lazy", [], "older-cursor", [], false);
      return <OutputContent artifacts={[]} loading={result.loading} error={result.error} />;
    }

    try {
      render(<LazyOutput />);
      expect(readSession).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }

    const merged = mergeOutputArtifacts(
      [
        { path: "old.pdf", executionRoot: "/workspace", version: "a".repeat(64), sizeBytes: 10, runId: "r0", itemId: "i0", title: "Old" },
        { path: "report.md", executionRoot: "/workspace", version: "b".repeat(64), sizeBytes: 20, runId: "r0", itemId: "i1", title: "Draft" },
      ],
      [declaredItem("item-new", [{ path: "report.md", title: "Final" }])],
    );
    expect(merged).toMatchObject([
      { path: "old.pdf", kind: "pdf", title: "Old" },
      { path: "report.md", kind: "file", itemId: "item-new", title: "Final" },
    ]);
  });

  it("hides OutputContent when empty without loading or error, and shows compact loading/error strips", () => {
    const { container, rerender } = render(<OutputContent artifacts={[]} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<OutputContent artifacts={[]} loading />);
    expect(screen.getByRole("status")).toHaveTextContent("正在读取更早的输出…");

    rerender(<OutputContent artifacts={[]} error="网络超时" />);
    expect(screen.getByRole("alert")).toHaveTextContent("更早的输出暂时无法读取：网络超时");
  });

  it("marks compact outputs unavailable with strikethrough and wrong-workspace tag without inline notes", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "eidosRuntime");
    Object.defineProperty(window, "eidosRuntime", {
      configurable: true,
      value: {
        readWorkspaceFilePreview: vi.fn().mockRejectedValue(new Error("文件不存在")),
      },
    });

    try {
      const { container } = render(
        <ArtifactProvider
          value={{
            sessionId: run.sessionId,
            executionRoot: "/workspace",
            openFile: vi.fn(),
            openBrowser: vi.fn(),
          }}
        >
          <OutputContent
            artifacts={[
              {
                path: "logs/deleted.txt",
                kind: "file",
                runId: run.id,
                itemId: "item-del",
                executionRoot: "/workspace",
                version: "a".repeat(64),
                sizeBytes: 12,
                title: "已移除的日志",
              },
              {
                path: "docs/other.md",
                kind: "file",
                runId: run.id,
                itemId: "item-other",
                executionRoot: "/other-workspace",
                version: "b".repeat(64),
                sizeBytes: 12,
                title: "跨目录报告",
              },
            ]}
          />
        </ArtifactProvider>,
      );

      const otherButton = screen.getByRole("button", { name: "打开 跨目录报告" });
      expect(otherButton).toBeDisabled();
      expect(otherButton.closest("article")).toHaveClass("artifact-result-card--wrong-workspace");
      expect(screen.getByText("其他目录")).toBeInTheDocument();

      const deletedButton = screen.getByRole("button", { name: "打开 已移除的日志" });
      fireEvent.click(deletedButton);

      await waitFor(() => expect(deletedButton).toBeDisabled());
      expect(deletedButton.closest("article")).toHaveClass("artifact-result-card--unavailable");
      expect(deletedButton).toHaveAttribute("title", "/workspace/logs/deleted.txt（文件已删除或无法访问）");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(container.querySelector(".turn-result-card__note")).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(window, "eidosRuntime", descriptor);
      else delete (window as Partial<Window>).eidosRuntime;
    }
  });
});
