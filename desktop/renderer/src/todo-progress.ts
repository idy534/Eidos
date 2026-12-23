// Step-list projection for the tray above the Composer. The list is the model's
// own declaration: it is shown as written, in any order, and never corrected.
import { isTodoListData, TODO_TOOL_NAME, type TodoItem, type TodoListSnapshot } from "../../shared/todos.js";
import type { Item, Run, SessionSnapshot } from "./contracts.js";
import { t } from "../../shared/i18n/index.js";

export type TodoDisplayStatus = TodoItem["status"] | "interrupted";

export interface TodoDisplayItem {
  /** Content plus occurrence: revisions are matched by step text, never by position. */
  key: string;
  content: string;
  status: TodoDisplayStatus;
}

export interface TodoSummary {
  text: string;
  status: TodoDisplayStatus;
  /** Further in-progress steps after the one shown. */
  more: number;
}

export interface TodoTrayModel {
  runId: string;
  items: TodoDisplayItem[];
  completed: number;
  total: number;
  summary: TodoSummary;
  /** The Run stopped, failed or was interrupted with steps left; the tray stays until the next Run. */
  ended: boolean;
  /** Approval or an answer is pending: the tray stays collapsed while it waits. */
  waiting: boolean;
}

const ACTIVE = new Set<Run["status"]>(["running", "waiting_approval", "waiting_input", "waiting_agents", "finalizing"]);
const STOPPED = new Set<Run["status"]>(["stopped", "canceled", "failed", "interrupted"]);
export const TODO_SEGMENTED_MAX = 8;

export function isTodoToolItem(item: Item): boolean {
  return item.toolCall?.toolName === TODO_TOOL_NAME;
}

function fromBuiltIn(item: Item): boolean {
  // Same rule as the Runtime's current list: only the built-in tool counts.
  const provenance = item.toolCall?.provenance;
  return provenance?.kind === "builtin" && provenance.sourceId === "eidos.todos";
}

/** The latest started Run of this session; queued messages and inherited history do not count. */
export function latestStartedRun(runs: readonly Run[]): Run | undefined {
  let latest: Run | undefined;
  for (const run of runs) {
    if (run.inherited || run.startedAt === undefined) continue;
    if (!latest || run.createdAt >= latest.createdAt) latest = run;
  }
  return latest;
}

/** Items of a successful update_todos call, or undefined for anything else. */
export function todoItemsFromResult(resultJson: string | undefined): TodoItem[] | undefined {
  if (!resultJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { outcome?: unknown }).outcome !== "success") return undefined;
  const data = (parsed as { data?: unknown }).data;
  if (!isTodoListData(data) || !Array.isArray(data.items) || data.items.length === 0) return undefined;
  return data.items;
}

/** The current list of one Run: its latest successful update_todos. */
export function latestTodoItems(items: readonly Item[], runId: string): TodoItem[] | undefined {
  const calls = items
    .filter((item) => item.runId === runId && isTodoToolItem(item) && item.toolCall?.status === "completed" && fromBuiltIn(item))
    .sort((a, b) => (a.toolCall!.modelStepIndex - b.toolCall!.modelStepIndex)
      || (a.toolCall!.batchOrder - b.toolCall!.batchOrder) || (a.ordinal - b.ordinal));
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const list = todoItemsFromResult(calls[index]!.toolCall?.resultJson);
    if (list) return list;
  }
  return undefined;
}

function keyed(items: readonly TodoItem[], stopped: boolean): TodoDisplayItem[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const occurrence = (seen.get(item.content) ?? 0) + 1;
    seen.set(item.content, occurrence);
    return {
      key: `${item.content}#${occurrence}`,
      content: item.content,
      status: stopped && item.status === "in_progress" ? "interrupted" : item.status,
    };
  });
}

export function todoSummary(items: readonly TodoDisplayItem[], ended: boolean): TodoSummary {
  if (ended) {
    const stoppedAt = items.find((item) => item.status === "interrupted") ?? items.find((item) => item.status !== "completed");
    if (stoppedAt) return { text: t("停在 {{content}}", { content: stoppedAt.content }), status: stoppedAt.status, more: 0 };
  }
  const active = items.filter((item) => item.status === "in_progress");
  if (active.length > 0) return { text: active[0]!.content, status: "in_progress", more: active.length - 1 };
  const next = items.find((item) => item.status === "pending");
  if (next) return { text: next.content, status: "pending", more: 0 };
  return { text: t("全部完成"), status: "completed", more: 0 };
}

/**
 * What the tray shows for this snapshot, or undefined when it should be hidden.
 * Live items win over the snapshot's currentTodoList, which covers lists whose
 * call is outside the loaded page.
 */
export function todoTrayModel(snapshot: Pick<SessionSnapshot, "runs" | "items" | "currentTodoList"> | undefined): TodoTrayModel | undefined {
  if (!snapshot) return undefined;
  const run = latestStartedRun(snapshot.runs);
  if (!run) return undefined;
  const fallback: TodoListSnapshot | undefined = snapshot.currentTodoList?.runId === run.id ? snapshot.currentTodoList : undefined;
  const list = latestTodoItems(snapshot.items, run.id) ?? fallback?.items;
  if (!list) return undefined;
  const allDone = list.every((item) => item.status === "completed");
  const ended = STOPPED.has(run.status) && !allDone;
  // A Run that succeeds drops the tray even with unchecked steps: the final reply is authoritative.
  if (!ACTIVE.has(run.status) && !ended) return undefined;
  const items = keyed(list, ended);
  return {
    runId: run.id,
    items,
    completed: items.filter((item) => item.status === "completed").length,
    total: items.length,
    summary: todoSummary(items, ended),
    ended,
    waiting: run.status === "waiting_approval" || run.status === "waiting_input",
  };
}
