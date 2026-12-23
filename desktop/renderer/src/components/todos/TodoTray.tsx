import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { TODO_SEGMENTED_MAX, type TodoDisplayItem, type TodoDisplayStatus, type TodoSummary, type TodoTrayModel } from "../../todo-progress.js";
import { ChevronDownIcon } from "../MenuIcons.js";
import { t } from "../../../../shared/i18n/index.js";

const EXIT_MS = 180;
/** Summary text and announcements stay at least this long, like the live activity line. */
const DWELL_MS = 1200;
const LABELS: Record<TodoDisplayStatus, string> = { get pending() { return t("待开始"); }, get in_progress() { return t("进行中"); }, get completed() { return t("已完成"); }, get interrupted() { return t("已中断"); } };
// Expanded or not is a per-session view preference kept for this window only.
const expandedBySession = new Map<string, boolean>();

/**
 * A step in progress shows a segment travelling around its ring while the Run works;
 * `still` stops it while the Run waits for the user.
 */
export function TodoStateIcon({ status, still = false }: { status: TodoDisplayStatus; still?: boolean }) {
  const moving = status === "in_progress" && !still;
  const trace = useRef<SVGCircleElement>(null);
  // Every trace runs from the document's time origin, so the summary icon and list icons
  // mounted later, or several parallel steps, move together instead of drifting apart.
  useLayoutEffect(() => {
    if (!moving || typeof trace.current?.getAnimations !== "function") return;
    for (const animation of trace.current.getAnimations()) {
      // Only the trace keyframes; the opacity transition keeps its own fade-in.
      if (animation instanceof CSSAnimation && animation.animationName === "todo-trace") animation.startTime = 0;
    }
  }, [moving]);
  return <span className="todo-state" data-status={status} data-still={still || undefined} aria-hidden="true">
    <svg viewBox="0 0 16 16">
      <circle className="todo-state__disc" cx="8" cy="8" r="6" />
      <circle className="todo-state__fill" cx="8" cy="8" r="6.5" />
      <circle ref={trace} className="todo-state__trace" cx="8" cy="8" r="6" pathLength={100} />
      <path className="todo-state__tick" d="M5.1 8.2 7.1 10.2 11.1 6" />
      <path className="todo-state__dash" d="M5.4 8h5.2" />
    </svg>
  </span>;
}

function TodoPips({ items }: { items: readonly TodoDisplayItem[] }) {
  if (items.length <= TODO_SEGMENTED_MAX) {
    return <span className="todo-pips" style={{ "--todo-steps": items.length } as CSSProperties} aria-hidden="true">
      {items.map((item) => <i key={item.key} data-status={item.status} />)}
    </span>;
  }
  // Past 8 steps a segment is too thin to read: one bar split into done, current and the rest.
  const count = (status: TodoDisplayStatus) => items.filter((item) => item.status === status).length;
  const interrupted = count("interrupted");
  return <span className="todo-pips" data-continuous="" aria-hidden="true">
    <i data-status="completed" style={{ flexGrow: count("completed") }} />
    <i data-status={interrupted ? "interrupted" : "in_progress"} style={{ flexGrow: count("in_progress") + interrupted }} />
    <i data-status="pending" style={{ flexGrow: count("pending") }} />
  </span>;
}

/** Keeps the last value for a short exit animation after it disappears. */
function useLingering<T>(value: T | undefined): { value: T | undefined; leaving: boolean } {
  const [last, setLast] = useState(value);
  if (value !== undefined && value !== last) setLast(value);
  useEffect(() => {
    if (value !== undefined) return;
    const timer = setTimeout(() => setLast(undefined), EXIT_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return { value: value ?? last, leaving: value === undefined && last !== undefined };
}

/** Each shown value stays at least DWELL_MS; a burst of updates shows only the latest. */
function useDwell<T>(value: T, equal: (a: T, b: T) => boolean): T {
  const [shown, setShown] = useState(value);
  const lastSwap = useRef(0);
  const settled = equal(shown, value);
  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => {
      lastSwap.current = Date.now();
      setShown(value);
    }, Math.max(0, lastSwap.current + DWELL_MS - Date.now()));
    return () => clearTimeout(timer);
  });
  return shown;
}

const sameSummary = (a: TodoSummary, b: TodoSummary) => a.text === b.text && a.status === b.status && a.more === b.more;

type Row = TodoDisplayItem & { leaving?: boolean };

/** The nearest earlier step of the old list that the new list keeps. */
function keptAnchor(list: readonly TodoDisplayItem[], index: number, keys: ReadonlySet<string>): string | null {
  for (let at = index - 1; at >= 0; at -= 1) if (keys.has(list[at]!.key)) return list[at]!.key;
  return null;
}

/** Removed steps fade out after the step they used to follow; kept steps change state in place. */
function useRowsWithExits(items: readonly TodoDisplayItem[]): Row[] {
  const previous = useRef(items);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [exits, setExits] = useState<Array<{ row: TodoDisplayItem; anchor: string | null }>>([]);
  useEffect(() => {
    const keys = new Set(items.map((item) => item.key));
    const removed = previous.current.flatMap((row, index) => keys.has(row.key) ? []
      : [{ row, anchor: keptAnchor(previous.current, index, keys) }]);
    previous.current = items;
    if (removed.length === 0) return;
    setExits((current) => [...current.filter((exit) => !keys.has(exit.row.key)), ...removed]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setExits((current) => current.filter((exit) => !removed.includes(exit)));
    }, EXIT_MS);
    timers.current.add(timer);
  }, [items]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const keys = new Set(items.map((item) => item.key));
  const rows: Row[] = [...items];
  for (const exit of exits) {
    if (keys.has(exit.row.key)) continue;
    const anchorAt = exit.anchor === null ? -1 : rows.findIndex((row) => row.key === exit.anchor);
    let at = exit.anchor !== null && anchorAt < 0 ? rows.length : anchorAt + 1;
    while (at < rows.length && rows[at]!.leaving) at += 1;
    rows.splice(at, 0, { ...exit.row, leaving: true });
  }
  return rows;
}

/** A polite announcement when a step is checked off; never the whole list. */
function useCompletionAnnouncement(items: readonly TodoDisplayItem[]): string {
  const previous = useRef(new Set(items.filter((item) => item.status === "completed").map((item) => item.key)));
  const [text, setText] = useState("");
  useEffect(() => {
    const done = items.filter((item) => item.status === "completed");
    const fresh = done.filter((item) => !previous.current.has(item.key));
    previous.current = new Set(done.map((item) => item.key));
    if (fresh.length > 0) setText(t("已完成：{{content}}", { content: fresh.at(-1)!.content }));
  }, [items]);
  return useDwell(text, Object.is);
}

function TodoTrayCard({ sessionId, model, leaving }: { sessionId: string; model: TodoTrayModel; leaving: boolean }) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(() => expandedBySession.get(sessionId) ?? false);
  // While approval or an answer is pending the tray folds away; a click still opens it.
  const [openWhileWaiting, setOpenWhileWaiting] = useState(false);
  const [wasWaiting, setWasWaiting] = useState(model.waiting);
  if (wasWaiting !== model.waiting) {
    setWasWaiting(model.waiting);
    setOpenWhileWaiting(false);
  }
  const open = model.waiting ? openWhileWaiting : expanded;
  const summary = useDwell(model.summary, sameSummary);
  const rows = useRowsWithExits(model.items);
  const announcement = useCompletionAnnouncement(model.items);
  const toggle = () => {
    if (model.waiting) {
      setOpenWhileWaiting(!open);
      return;
    }
    expandedBySession.set(sessionId, !expanded);
    setExpanded(!expanded);
  };
  const label = t("已完成 {{completed}} / {{count}} 步，{{text}}{{value}}", { completed: model.completed, count: model.total, text: summary.text, value: summary.more ? t("，另有 {{more}} 步进行中", { more: summary.more }) : "" });
  return <section className="todo-tray" aria-label={t("步骤进度")} data-expanded={open || undefined}
    data-ended={model.ended || undefined} data-current={summary.status} data-leaving={leaving || undefined}>
    <button type="button" className="todo-tray__summary" aria-expanded={open} aria-controls={open ? bodyId : undefined} aria-label={label} onClick={toggle}>
      <TodoStateIcon status={summary.status} still={model.waiting} />
      <span key={summary.text} className="todo-tray__current">{summary.text}</span>
      {summary.more > 0 && <span className="todo-tray__more" aria-hidden="true">+{summary.more}</span>}
      <TodoPips items={model.items} />
      <span className="todo-tray__count" aria-hidden="true">{model.completed}/{model.total}</span>
      <ChevronDownIcon className="todo-tray__chevron" aria-hidden="true" />
    </button>
    {open && <div className="todo-tray__body" id={bodyId}>
      <ol className="todo-list">
        {rows.map((row) => <li key={row.key} data-status={row.status} data-leaving={row.leaving || undefined}>
          <TodoStateIcon status={row.status} still={model.waiting} />
          <span className="todo-list__text">{row.content}</span>
          <span className="todo-sr">{t("，{{LABELS}}", { LABELS: LABELS[row.status] })}</span>
        </li>)}
      </ol>
    </div>}
    <span className="todo-sr" role="status" aria-live="polite">{announcement}</span>
  </section>;
}

/** The single place that shows step progress, docked above the Composer. */
export function TodoTray({ sessionId, model }: { sessionId: string; model: TodoTrayModel | undefined }) {
  const shown = useLingering(model);
  if (!shown.value) return null;
  return <TodoTrayCard key={shown.value.runId} sessionId={sessionId} model={shown.value} leaving={shown.leaving} />;
}
