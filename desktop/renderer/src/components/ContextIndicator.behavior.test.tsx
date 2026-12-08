import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextIndicator, type ContextIndicatorHandle } from "./ContextIndicator.js";
import type { ContextDetails } from "../../../shared/context-management.js";

const usage = { activeTokens: 12000, windowTokens: 128000, percentUsed: 9.4, source: "provider" as const };
const details: ContextDetails = {
  runId: "run-1", measurement: "provider", activeTokens: 12000, contextWindowTokens: 128000,
  sections: [{ name: "tool_results", tokens: 12000 }], manualPending: false,
  lastEstimationErrorPercent: -4.5, calibrationSamples: 3,
};

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); } },
  });
});
afterEach(() => vi.restoreAllMocks());

it("shows context usage shares without cache hit rate or compact button", async () => {
  render(<ContextIndicator usage={usage} details={{ ...details, cacheReadTokens: 6400, cacheHitRatePercent: 53.3 }} runId="run-1" />);
  fireEvent.click(screen.getByRole("button", { name: "查看上下文详情" }));
  expect(await screen.findByRole("dialog", { name: "上下文详情" })).toBeInTheDocument();
  expect(await screen.findByText(/已使用 12K\/ 128K/)).toBeInTheDocument();
  expect(screen.queryByText(/Provider 实测/)).toBeNull();
  expect(screen.getByText("工具结果")).toBeInTheDocument();
  expect(screen.queryByText(/缓存命中/)).toBeNull();
  expect(screen.queryByRole("button", { name: "压缩上下文" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭上下文详情" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("uses the same controlled snapshot as the ring and clears it when switching runs", async () => {
  const readContextDetails = vi.fn();
  Object.defineProperty(window, "eidosRuntime", { configurable: true, value: { readContextDetails } });
  const view = render(<ContextIndicator usage={usage} details={details} runId="run-1" />);
  fireEvent.click(screen.getByRole("button", { name: "查看上下文详情" }));
  expect(await screen.findByText(/已使用 12K\/ 128K/)).toBeInTheDocument();
  expect(readContextDetails).not.toHaveBeenCalled();
  view.rerender(<ContextIndicator usage={undefined} details={undefined} runId="run-2" />);
  await waitFor(() => expect(screen.queryByText(/已使用 12K\/ 128K/)).toBeNull());
});

it("shows memory and skills as separate context categories", async () => {
  render(<ContextIndicator usage={usage} runId="run-1" details={{ ...details, sections: [
    { name: "instructions", tokens: 3000 }, { name: "memory", tokens: 5000 },
    { name: "skills", tokens: 2000 }, { name: "conversation", tokens: 2000 },
  ] }} />);
  fireEvent.click(screen.getByRole("button", { name: "查看上下文详情" }));
  expect(await screen.findByText("记忆")).toBeInTheDocument();
  expect(screen.getByText("技能")).toBeInTheDocument();
  expect(screen.getByText("系统提示词")).toBeInTheDocument();
  const memory = screen.getByTitle(/记忆: 5K/);
  expect(memory).toHaveStyle({ backgroundColor: "#f59e0b" });
});

it("keeps the detail panel readable while context statistics are loading", async () => {
  Object.defineProperty(window, "eidosRuntime", { configurable: true, value: {
    readContextDetails: vi.fn(() => new Promise(() => {})),
  } });
  render(<ContextIndicator usage={usage} runId="run-1" />);
  fireEvent.click(screen.getByRole("button", { name: "查看上下文详情" }));
  expect(await screen.findByRole("status")).toHaveTextContent("系统正在读取统计");
  expect(screen.queryByRole("button", { name: "压缩上下文" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("opens the detail dialog imperatively when runId is present and ignores open() without a runId", async () => {
  const ref = createRef<ContextIndicatorHandle>();
  const view = render(<ContextIndicator ref={ref} usage={usage} details={details} />);
  act(() => {
    ref.current?.open();
  });
  expect(screen.queryByRole("dialog", { name: "上下文详情" })).toBeNull();

  view.rerender(<ContextIndicator ref={ref} usage={usage} details={details} runId="run-1" />);
  act(() => {
    ref.current?.open();
  });
  expect(await screen.findByRole("dialog", { name: "上下文详情" })).toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "上下文详情" })).toBeNull());
});

it("portals the detail dialog to document.body and keeps it within a narrowed workspace column", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });

  let columnRect = new DOMRect(275, 0, 410, 600);
  let triggerRect = new DOMRect(410, 540, 18, 18);
  const dialogRect = new DOMRect(0, 0, 280, 310);

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("workspace-main-column")) return columnRect;
    if (this.classList.contains("context-indicator-trigger")) return triggerRect;
    if (this.classList.contains("context-details-dialog")) return dialogRect;
    return new DOMRect(0, 0, 0, 0);
  });

  const { container } = render(
    <div className="workspace-main-column">
      <ContextIndicator usage={usage} details={details} runId="run-1" />
    </div>,
  );

  fireEvent.click(screen.getByRole("button", { name: "查看上下文详情" }));
  const dialog = await screen.findByRole("dialog", { name: "上下文详情" });

  // Portaled out of the clipping container into document.body
  expect(dialog.parentElement).toBe(document.body);
  expect(container.querySelector(".context-details-dialog")).toBeNull();

  // Trigger right (428) - panel width (280) = 148 would spill left of column (275),
  // so it clamps inside the workspace column at 275 + 8 = 283.
  expect(dialog).toHaveStyle({ left: "283px", top: "220px" });

  // Clicking inside the portaled dialog keeps it open
  fireEvent.pointerDown(dialog);
  expect(screen.getByRole("dialog", { name: "上下文详情" })).toBeInTheDocument();

  // When the workspace column narrows further than the dialog (e.g. 256px) and window resizes,
  // it recalculates and stays within the viewport without clipping.
  columnRect = new DOMRect(280, 0, 256, 600);
  triggerRect = new DOMRect(382, 540, 18, 18);
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  expect(dialog).toHaveStyle({ left: "288px", top: "220px" });

  // Clicking outside closes the portaled dialog
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "上下文详情" })).toBeNull());
});
