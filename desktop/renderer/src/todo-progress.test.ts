import assert from "node:assert/strict";
import test from "node:test";
import type { TodoItem, TodoListSnapshot } from "../../shared/todos.js";
import type { Item, Run } from "./contracts.js";
import { latestStartedRun, latestTodoItems, todoTrayModel } from "./todo-progress.js";

const sessionId = "session-todos";

function run(id: string, status: Run["status"], createdAt: number, extra: Partial<Run> = {}): Run {
  return { id, sessionId, status, modelId: "deepseek-v4-flash", modelStepCount: 1, createdAt, startedAt: createdAt, updatedAt: createdAt, ...extra };
}

function steps(...statuses: TodoItem["status"][]): TodoItem[] {
  return statuses.map((status, index) => ({ content: `step ${index + 1}`, status }));
}

function todoCall(runId: string, items: TodoItem[], { step = 1, batch = 0, outcome = "success", sourceId = "eidos.todos" } = {}): Item {
  const id = `todo-${runId}-${step}-${batch}`;
  return {
    id, sessionId, runId, ordinal: step * 10 + batch, kind: "tool_call", status: "completed", createdAt: step,
    toolCall: {
      id: `call-${id}`, itemId: id, modelStepIndex: step, batchOrder: batch, providerCallId: id, toolName: "update_todos",
      status: "completed", startedAt: step,
      provenance: { kind: sourceId === "eidos.todos" ? "builtin" : "mcp", sourceId, sourceVersion: "1", contentHash: "a".repeat(64) },
      resultJson: JSON.stringify({ outcome, code: outcome === "success" ? "ok" : "todo_items_invalid", summary: "", data: outcome === "success"
        ? { items, completed: items.filter((item) => item.status === "completed").length, total: items.length } : {} }),
    },
  } as Item;
}

test("the tray follows the latest started Run, not queued or inherited ones", () => {
  const { startedAt: _notStarted, ...queued } = run("c", "queued", 3);
  const runs = [run("a", "succeeded", 1), run("b", "running", 2), queued, run("d", "succeeded", 4, { inherited: true })];
  assert.equal(latestStartedRun(runs)?.id, "b");
});

test("the latest valid call of the Run wins; errors and foreign tools are skipped", () => {
  const items = [
    todoCall("r", steps("in_progress", "pending"), { step: 1 }),
    todoCall("r", steps("completed", "in_progress"), { step: 1, batch: 1 }),
    todoCall("r", steps("pending"), { step: 2, outcome: "error" }),
    todoCall("r", steps("completed", "completed"), { step: 2, batch: 1, sourceId: "spoof" }),
    todoCall("other", steps("completed"), { step: 9 }),
  ];
  assert.deepEqual(latestTodoItems(items, "r")?.map((item) => item.status), ["completed", "in_progress"]);
});

test("any order and several steps in progress are shown as written", () => {
  const items: TodoItem[] = [
    { content: "read", status: "completed" },
    { content: "add parameter", status: "in_progress" },
    { content: "update menu", status: "in_progress" },
    { content: "write tests", status: "completed" },
    { content: "run tests", status: "pending" },
  ];
  const model = todoTrayModel({ runs: [run("r", "running", 1)], items: [todoCall("r", items)] });
  assert.ok(model);
  assert.deepEqual(model.items.map((item) => item.status), ["completed", "in_progress", "in_progress", "completed", "pending"]);
  assert.deepEqual(model.summary, { text: "add parameter", status: "in_progress", more: 1 });
  assert.equal(model.completed, 2);
  assert.equal(model.total, 5);
});

test("without a step in progress the next pending step is shown; all done reads as complete", () => {
  const pending = todoTrayModel({ runs: [run("r", "running", 1)], items: [todoCall("r", steps("completed", "pending", "pending"))] });
  assert.deepEqual(pending?.summary, { text: "step 2", status: "pending", more: 0 });
  const done = todoTrayModel({ runs: [run("r", "finalizing", 1)], items: [todoCall("r", steps("completed", "completed"))] });
  assert.deepEqual(done?.summary, { text: "全部完成", status: "completed", more: 0 });
});

test("a successful Run drops the tray even with unchecked steps", () => {
  assert.equal(todoTrayModel({ runs: [run("r", "succeeded", 1)], items: [todoCall("r", steps("completed", "pending"))] }), undefined);
});

test("a stopped Run keeps the tray at the step where it stopped", () => {
  const model = todoTrayModel({ runs: [run("r", "canceled", 1)], items: [todoCall("r", steps("completed", "in_progress", "pending"))] });
  assert.ok(model);
  assert.equal(model.ended, true);
  assert.deepEqual(model.items.map((item) => item.status), ["completed", "interrupted", "pending"]);
  assert.deepEqual(model.summary, { text: "停在 step 2", status: "interrupted", more: 0 });
  const noCurrent = todoTrayModel({ runs: [run("r", "failed", 1)], items: [todoCall("r", steps("completed", "pending"))] });
  assert.equal(noCurrent?.summary.text, "停在 step 2");
  assert.equal(todoTrayModel({ runs: [run("r", "interrupted", 1)], items: [todoCall("r", steps("completed"))] }), undefined);
});

test("the snapshot list covers a call outside the loaded page, but only for the same Run", () => {
  const currentTodoList: TodoListSnapshot = {
    runId: "r", itemId: "old", items: steps("completed", "in_progress") as TodoListSnapshot["items"], completed: 1, total: 2,
  };
  assert.equal(todoTrayModel({ runs: [run("r", "running", 1)], items: [], currentTodoList })?.summary.text, "step 2");
  assert.equal(todoTrayModel({ runs: [run("r2", "running", 2)], items: [], currentTodoList }), undefined);
  const live = todoTrayModel({ runs: [run("r", "running", 1)], items: [todoCall("r", steps("completed", "completed", "in_progress"))], currentTodoList });
  assert.equal(live?.summary.text, "step 3");
});

test("repeated step text gets distinct keys and waiting states are flagged", () => {
  const model = todoTrayModel({ runs: [run("r", "waiting_approval", 1)], items: [todoCall("r", [
    { content: "run tests", status: "completed" }, { content: "fix", status: "in_progress" }, { content: "run tests", status: "pending" },
  ])] });
  assert.deepEqual(model?.items.map((item) => item.key), ["run tests#1", "fix#1", "run tests#2"]);
  assert.equal(model?.waiting, true);
});
