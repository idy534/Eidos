import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TodoItem } from "../../../../shared/todos.js";
import type { Item, Run } from "../../contracts.js";
import { todoTrayModel, type TodoTrayModel } from "../../todo-progress.js";
import { ExecutionFeed } from "../ExecutionFeed.js";
import { TodoTray } from "./TodoTray.js";

const sessionId = "session-tray";
let sessionCounter = 0;

function run(status: Run["status"] = "running"): Run {
  return { id: "run-tray", sessionId, status, modelId: "deepseek-v4-flash", modelStepCount: 1, createdAt: 1, startedAt: 1, updatedAt: 1 };
}

function todoItem(items: TodoItem[], { step = 1, outcome = "success" } = {}): Item {
  const id = `todo-${step}`;
  return {
    id, sessionId, runId: "run-tray", ordinal: step, kind: "tool_call", status: "completed", createdAt: step,
    toolCall: {
      id: `call-${id}`, itemId: id, modelStepIndex: step, batchOrder: 0, providerCallId: id, toolName: "update_todos", status: "completed",
      startedAt: step, argumentsJson: JSON.stringify({ items }),
      provenance: { kind: "builtin", sourceId: "eidos.todos", sourceVersion: "1", contentHash: "a".repeat(64) },
      resultJson: JSON.stringify({ outcome, code: "ok", summary: "", data: outcome === "success"
        ? { items, completed: items.filter((item) => item.status === "completed").length, total: items.length } : {} }),
    },
  } as Item;
}

function model(items: TodoItem[], status: Run["status"] = "running"): TodoTrayModel | undefined {
  return todoTrayModel({ runs: [run(status)], items: [todoItem(items)] });
}

const BASE: TodoItem[] = [
  { content: "梳理现有筛选逻辑", status: "completed" },
  { content: "增加 projectId 参数", status: "completed" },
  { content: "更新侧栏筛选菜单", status: "in_progress" },
  { content: "补充行为测试", status: "pending" },
  { content: "运行定向测试", status: "pending" },
];

function renderTray(value: TodoTrayModel | undefined) {
  // Each test gets its own session so the remembered expansion does not leak.
  const id = `${sessionId}-${sessionCounter += 1}`;
  const view = render(<TodoTray sessionId={id} model={value} />);
  return { ...view, rerenderTray: (next: TodoTrayModel | undefined) => view.rerender(<TodoTray sessionId={id} model={next} />) };
}

afterEach(() => vi.useRealTimers());

describe("TodoTray", () => {
  it("shows one collapsed row and expands to the full list", () => {
    const { container } = renderTray(model(BASE));
    const summary = screen.getByRole("button", { name: "已完成 2 / 5 步，更新侧栏筛选菜单" });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("更新侧栏筛选菜单")).toBeVisible();
    expect(screen.getByText("2/5")).toBeVisible();
    expect(container.querySelectorAll(".todo-pips i")).toHaveLength(5);
    expect(screen.queryByRole("list")).toBeNull();
    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["completed", "completed", "in_progress", "pending", "pending"]);
    expect(rows[2]).toHaveTextContent("更新侧栏筛选菜单，进行中");
  });

  it("marks further steps in progress and keeps out-of-order completion by position", () => {
    const { container } = renderTray(model([
      { content: "梳理", status: "completed" }, { content: "加参数", status: "in_progress" },
      { content: "改菜单", status: "in_progress" }, { content: "写测试", status: "completed" }, { content: "跑测试", status: "pending" },
    ]));
    expect(screen.getByRole("button", { name: /另有 1 步进行中/ })).toBeVisible();
    expect(screen.getByText("+1")).toBeVisible();
    expect([...container.querySelectorAll(".todo-pips i")].map((pip) => pip.getAttribute("data-status")))
      .toEqual(["completed", "in_progress", "in_progress", "completed", "pending"]);
  });

  it("switches to a continuous bar past eight steps", () => {
    const many = (count: number) => Array.from({ length: count }, (_, index): TodoItem => ({
      content: `step ${index + 1}`, status: index < 3 ? "completed" : index === 3 ? "in_progress" : "pending",
    }));
    const { container, rerenderTray } = renderTray(model(many(8)));
    expect(container.querySelector(".todo-pips")).not.toHaveAttribute("data-continuous");
    rerenderTray(model(many(9)));
    const bar = container.querySelector(".todo-pips")!;
    expect(bar).toHaveAttribute("data-continuous");
    expect([...bar.querySelectorAll("i")].map((pip) => (pip as HTMLElement).style.flexGrow)).toEqual(["3", "1", "5"]);
  });

  it("folds while approval is pending and restores the reader's choice afterwards", () => {
    const { container, rerenderTray } = renderTray(model(BASE));
    // The current step's icon carries a moving trace while the Run works and holds still while it waits.
    const icon = () => container.querySelector(".todo-tray__summary .todo-state")!;
    expect(icon()).toHaveAttribute("data-status", "in_progress");
    expect(icon().querySelector(".todo-state__trace")).not.toBeNull();
    expect(icon()).not.toHaveAttribute("data-still");
    fireEvent.click(screen.getByRole("button", { name: /已完成 2/ }));
    expect(screen.getByRole("list")).toBeVisible();
    rerenderTray(model(BASE, "waiting_approval"));
    expect(screen.queryByRole("list")).toBeNull();
    expect(icon()).toHaveAttribute("data-still");
    rerenderTray(model(BASE, "running"));
    expect(screen.getByRole("list")).toBeVisible();
    expect(icon()).not.toHaveAttribute("data-still");
  });

  it("matches revised steps by text: removed steps fade out, kept steps change in place", () => {
    vi.useFakeTimers();
    const { rerenderTray } = renderTray(model(BASE));
    fireEvent.click(screen.getByRole("button", { name: /已完成 2/ }));
    const list = () => within(screen.getByRole("list"));
    const kept = list().getByText("更新侧栏筛选菜单").closest("li")!;
    rerenderTray(model([
      BASE[0]!, BASE[1]!, { content: "确认分页参数", status: "in_progress" },
      { content: "更新侧栏筛选菜单", status: "pending" }, { content: "补充并运行行为测试", status: "pending" },
    ]));
    expect(list().getByText("更新侧栏筛选菜单").closest("li")).toBe(kept);
    expect(kept).toHaveAttribute("data-status", "pending");
    // Removed steps fade out after the step they used to follow, not at their old index.
    expect(list().getAllByRole("listitem").map((row) => row.querySelector(".todo-list__text")!.textContent)).toEqual([
      "梳理现有筛选逻辑", "增加 projectId 参数", "确认分页参数", "更新侧栏筛选菜单", "补充行为测试", "运行定向测试", "补充并运行行为测试",
    ]);
    expect(list().getByText("补充行为测试").closest("li")).toHaveAttribute("data-leaving");
    expect(list().getByText("确认分页参数").closest("li")).not.toHaveAttribute("data-leaving");
    act(() => vi.advanceTimersByTime(200));
    expect(list().queryByText("补充行为测试")).toBeNull();
    expect(list().queryByText("运行定向测试")).toBeNull();
    expect(list().getAllByRole("listitem")).toHaveLength(5);
  });

  it("keeps each summary for at least 1.2 seconds and then shows only the latest", () => {
    vi.useFakeTimers();
    const { rerenderTray } = renderTray(model(BASE));
    const advance = (done: number) => model(BASE.map((item, index): TodoItem => ({
      ...item, status: index < done ? "completed" : index === done ? "in_progress" : "pending",
    })));
    rerenderTray(advance(3));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByText("补充行为测试")).toBeVisible();
    rerenderTray(advance(4));
    act(() => vi.advanceTimersByTime(600));
    expect(screen.getByText("补充行为测试")).toBeVisible();
    expect(screen.getByText("4/5")).toBeVisible();
    act(() => vi.advanceTimersByTime(700));
    expect(screen.getByText("运行定向测试")).toBeVisible();
  });

  it("stays where a stopped Run left off and fades out after a successful one", () => {
    vi.useFakeTimers();
    const { container, rerenderTray } = renderTray(model(BASE));
    rerenderTray(model(BASE, "canceled"));
    act(() => vi.advanceTimersByTime(1300));
    expect(screen.getByText("停在 更新侧栏筛选菜单")).toBeVisible();
    expect(container.querySelector(".todo-tray")).toHaveAttribute("data-ended");
    rerenderTray(model(BASE, "succeeded"));
    expect(container.querySelector(".todo-tray")).toHaveAttribute("data-leaving");
    act(() => vi.advanceTimersByTime(200));
    expect(container.querySelector(".todo-tray")).toBeNull();
  });
});

describe("ExecutionFeed", () => {
  it("never shows update_todos calls, successful or not", () => {
    const shell: Item = {
      id: "shell", sessionId, runId: "run-tray", ordinal: 3, kind: "command_execution", status: "completed", createdAt: 3,
      toolCall: { id: "call-shell", itemId: "shell", modelStepIndex: 3, batchOrder: 0, providerCallId: "shell", toolName: "run_shell",
        status: "completed", startedAt: 3, argumentsJson: JSON.stringify({ command: "pnpm vitest" }) },
    } as Item;
    const { container } = render(<ExecutionFeed runs={[run()]} approvals={[]} items={[
      todoItem(BASE, { step: 1 }), todoItem(BASE, { step: 2, outcome: "error" }), shell,
    ]} />);
    expect(container).toHaveTextContent("pnpm vitest");
    expect(container).not.toHaveTextContent("update_todos");
    expect(container).not.toHaveTextContent("更新侧栏筛选菜单");
  });
});
