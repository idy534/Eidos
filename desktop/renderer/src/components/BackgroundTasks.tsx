import { useEffect, useMemo, useState } from "react";
import type { BackgroundTaskList, BackgroundTaskSummary } from "../../../shared/background-tasks.js";
import type { Item } from "../contracts.js";
import { userFacingError } from "../session-state.js";
import { AlertBanner } from "./AlertBanner.js";
import { formatItemTime, shellOutputSegments } from "./ExecutionFeed.js";

export { BackgroundTaskOpener, useBackgroundTaskOpener } from "./background-task-opener.js";

const RELOAD_ON = new Set(["backgroundTask/changed", "run/updated", "run/completed"]);

export function useBackgroundTasks(sessionId: string | undefined, ready: boolean) {
  const [list, setList] = useState<BackgroundTaskList>();
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState<string>();

  useEffect(() => {
    setList(undefined);
    setError("");
    if (!sessionId || !ready || typeof window.eidosRuntime?.readBackgroundTasks !== "function") return;
    let disposed = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const current = ++generation;
      void window.eidosRuntime.readBackgroundTasks(sessionId).then((value) => {
        if (!disposed && generation === current) {
          setList(value);
          setError("");
        }
      }).catch((cause: unknown) => {
        if (!disposed && generation === current) setError(userFacingError(cause));
      });
    };
    load();
    const unsubscribe = window.eidosRuntime.onNotification((notification) => {
      if (!RELOAD_ON.has(notification.method) || !("sessionId" in notification.params)
        || notification.params.sessionId !== sessionId || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        load();
      }, 250);
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [sessionId, ready]);

  const stop = async (task: BackgroundTaskSummary) => {
    setStopping(task.toolCallId);
    try {
      const value = await window.eidosRuntime.stopBackgroundTask(task.runId, task.toolCallId);
      setList((current) => current && {
        ...current, tasks: current.tasks.map((entry) => entry.toolCallId === value.toolCallId ? value : entry),
      });
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setStopping(undefined);
    }
  };

  return { list, error, stopping, stop };
}

/** A clock for durations of running commands; it only ticks while one runs. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

/** Scroll the Feed to a command's row, opening the groups that fold it. */
export function locateFeedItem(itemId: string): void {
  const element = document.getElementById(`item-${itemId}`);
  if (!element) return;
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
  }
  element.scrollIntoView?.({ block: "center", inline: "nearest" });
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  return minutes ? `${minutes}m${String(rest).padStart(2, "0")}s` : `${rest}s`;
}

export function taskDuration(task: BackgroundTaskSummary, now: number): string {
  return formatDuration((task.endedAt ?? now) - task.startedAt);
}

export function taskTitle(task: BackgroundTaskSummary): string {
  return task.displayIntent?.trim() || task.command;
}

/** A command whose started process exited still owns its leftover processes. */
export function isRunning(task: BackgroundTaskSummary): boolean {
  return task.status === "running";
}

export function taskResult(task: BackgroundTaskSummary): string {
  switch (task.status) {
    case "running":
      return task.leaderExitCode !== null && task.leaderExitCode !== undefined ? "主进程已退出" : "运行中";
    case "succeeded":
      return "成功";
    case "failed":
      return task.exitCode !== null && task.exitCode !== undefined ? `退出码 ${task.exitCode}` : "失败";
    case "stopped":
      return task.stoppedBy === "user" ? "你已停止" : "已停止";
    case "canceled":
      return "已取消";
    case "unknown":
      return "结果未知";
  }
}

const DOT_STATUS: Record<BackgroundTaskSummary["status"], string> = {
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
  stopped: "stopped",
  canceled: "canceled",
  unknown: "interrupted",
};

const DELIVERY_LABELS: Record<NonNullable<BackgroundTaskSummary["delivery"]>, string> = {
  pending: "待送达",
  notice: "已收到",
  poll: "已自行查看",
};

const ORIGIN_LABELS: Record<BackgroundTaskSummary["origin"], string> = {
  auto: "超时后自动转入",
  explicit: "直接在后台启动",
  promoted: "运行中转入",
};

export function BackgroundTaskDot({ task }: { task: BackgroundTaskSummary }) {
  return <span className={`agent-status-dot agent-status-dot--${DOT_STATUS[task.status]}`} aria-hidden="true" />;
}

export function BackgroundTaskRows({
  tasks,
  now,
  onOpen,
  compact = false,
}: {
  tasks: readonly BackgroundTaskSummary[];
  now: number;
  onOpen: (task: BackgroundTaskSummary) => void;
  compact?: boolean;
}) {
  return (
    <div className={`background-task-list${compact ? " background-task-list--compact" : ""}`} role="list">
      {tasks.map((task) => {
        const title = taskTitle(task);
        return (
          <button
            key={task.toolCallId}
            type="button"
            role="listitem"
            className="background-task-row"
            onClick={() => onOpen(task)}
            title={task.command}
            aria-label={`${title} · ${taskResult(task)} · ${taskDuration(task, now)}`}
          >
            <BackgroundTaskDot task={task} />
            <span className="background-task-row__main">
              <span className="background-task-row__title">{title}</span>
              {!compact && title !== task.command && <code className="background-task-row__command">{task.command}</code>}
            </span>
            <span className="background-task-row__meta">
              <span className="background-task-row__time">{taskDuration(task, now)}</span>
              {!compact && (
                <span className={`background-task-row__result background-task-row__result--${task.status}`}>{taskResult(task)}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

type Filter = "all" | "running" | "finished";

export function BackgroundTaskPanel({
  list,
  error,
  taskId,
  latestRunId,
  items,
  stopping,
  onOpen,
  onBack,
  onStop,
  onLocate,
}: {
  list: BackgroundTaskList | undefined;
  error: string;
  taskId: string | undefined;
  latestRunId: string | undefined;
  items: readonly Item[];
  stopping: string | undefined;
  onOpen: (task: BackgroundTaskSummary) => void;
  onBack: () => void;
  onStop: (task: BackgroundTaskSummary) => void;
  onLocate?: ((itemId: string) => void) | undefined;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const tasks = useMemo(() => list?.tasks ?? [], [list]);
  const now = useNow(tasks.some(isRunning));
  const task = tasks.find((entry) => entry.toolCallId === taskId);
  const runningCount = tasks.filter(isRunning).length;
  const visible = tasks.filter((entry) => filter === "all" || (filter === "running") === isRunning(entry));
  const groups = [
    { label: "本轮", tasks: visible.filter((entry) => entry.runId === latestRunId) },
    { label: "更早", tasks: visible.filter((entry) => entry.runId !== latestRunId) },
  ].filter((group) => group.tasks.length > 0);

  return (
    <section className="agent-workspace background-tasks" aria-label="后台任务">
      {error && <AlertBanner tone="error">{error}</AlertBanner>}
      {!task && (
        <div className="agent-workspace__overview">
          <header className="agent-overview-header">
            <div className="agent-overview-header__title-row">
              <h2>后台任务</h2>
              <span className="agent-overview-count">{tasks.length}</span>
            </div>
            {tasks.length > 0 && (
              <div className="agent-filter-pills" role="tablist" aria-label="筛选后台任务">
                {([
                  ["all", `全部 (${tasks.length})`],
                  ["running", `运行中 (${runningCount})`],
                  ["finished", `已完成 (${tasks.length - runningCount})`],
                ] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={filter === value}
                    className={`agent-filter-pill${filter === value ? " agent-filter-pill--active" : ""}`}
                    onClick={() => setFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </header>
          <div className="background-tasks__groups">
            {tasks.length === 0 && list && <p className="background-tasks__empty">暂无后台任务</p>}
            {groups.map((group) => (
              <section key={group.label} className="background-tasks__group" aria-label={group.label}>
                <h3 className="background-tasks__group-label">{group.label}</h3>
                <BackgroundTaskRows tasks={group.tasks} now={now} onOpen={onOpen} />
              </section>
            ))}
          </div>
        </div>
      )}
      {task && (
        <BackgroundTaskDetail
          task={task}
          now={now}
          item={items.find((entry) => entry.id === task.itemId)}
          stopping={stopping === task.toolCallId}
          onBack={onBack}
          onStop={() => onStop(task)}
          onLocate={onLocate}
        />
      )}
    </section>
  );
}

function BackgroundTaskDetail({
  task,
  now,
  item,
  stopping,
  onBack,
  onStop,
  onLocate,
}: {
  task: BackgroundTaskSummary;
  now: number;
  item: Item | undefined;
  stopping: boolean;
  onBack: () => void;
  onStop: () => void;
  onLocate?: ((itemId: string) => void) | undefined;
}) {
  const running = isRunning(task);
  // The live preview is the same text the Feed shows; a finished command
  // falls back to the retained tail of its result.
  const output = useMemo(() => {
    const segments = shellOutputSegments(item?.content, task.outputPreview ?? "", "");
    return segments.map((segment) => segment.content).join("\n");
  }, [item?.content, task.outputPreview]);
  return (
    <article className="agent-detail-view background-task-detail">
      <header className="agent-detail-header">
        <div className="agent-detail-header__main">
          <button type="button" className="agent-detail-back-btn" aria-label="返回后台任务列表" onClick={onBack}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 3.5L5.5 8l4.5 4.5" />
            </svg>
            <span>全部</span>
          </button>
          <div className="agent-heading__name-wrap" title={taskTitle(task)}>
            <BackgroundTaskDot task={task} />
            <span className="background-task-detail__title">{taskTitle(task)}</span>
          </div>
        </div>
        <div className="agent-heading__actions">
          {running && (
            <button
              type="button"
              className={`agent-stop-button${stopping ? " agent-stop-button--stopping" : ""}`}
              disabled={stopping}
              onClick={onStop}
              aria-label={stopping ? "停止中…" : "停止"}
            >
              {stopping ? (
                <span className="agent-stop-button__spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 16 16" width="10" height="10" fill="currentColor" aria-hidden="true" className="agent-stop-button__icon">
                  <rect x="3" y="3" width="10" height="10" rx="2" />
                </svg>
              )}
              <span className="agent-stop-button__text">{stopping ? "停止中…" : "停止"}</span>
            </button>
          )}
        </div>
      </header>
      <div className="background-task-detail__body">
        <dl className="background-task-detail__facts">
          <dt>命令</dt>
          <dd><code>{task.command}</code></dd>
          <dt>目录</dt>
          <dd><code>{task.cwd}</code></dd>
          <dt>开始</dt>
          <dd>{formatItemTime(task.startedAt)}</dd>
          <dt>时长</dt>
          <dd>{taskDuration(task, now)}</dd>
          <dt>结果</dt>
          <dd className={`background-task-row__result--${task.status}`}>{taskResult(task)}</dd>
          <dt>模型</dt>
          <dd>{task.delivery ? DELIVERY_LABELS[task.delivery] : "等待结果"}</dd>
          <dt>来源</dt>
          <dd>{ORIGIN_LABELS[task.origin]}</dd>
        </dl>
        <pre className="shell-output background-task-detail__output" aria-label="命令输出">
          {output || (running ? "尚未输出" : "无输出")}
        </pre>
        {onLocate && (
          <button type="button" className="background-task-detail__locate" onClick={() => onLocate(task.itemId)}>
            在对话中定位
          </button>
        )}
      </div>
    </article>
  );
}
