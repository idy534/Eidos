import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentSummary, CollaborationState } from "../../../shared/collaboration.generated.js";
import type { ApprovalRequest, Item, Run, SessionSnapshot, ModelOption } from "../contracts.js";
import { ApprovalComposer } from "./ApprovalComposer.js";
import { ExecutionFeed, formatItemTime } from "./ExecutionFeed.js";
import { userFacingError } from "../session-state.js";
import { terminalRunPresentation } from "../run-presentation.js";
import { getProviderName } from "./ProviderLogo.js";
import { mergeContextCompactions } from "../context-compaction.js";
import { mergeModelRetries } from "../model-retry.js";
import { EmptyState } from "./EmptyState.js";
import { AlertBanner } from "./AlertBanner.js";
import { AgentChangesView, AgentMessageComposer, formatAgentUsage } from "./AgentWorkspaceTools.js";
import { t } from "../../../shared/i18n/index.js";

const active = new Set([
  "queued",
  "running",
  "waiting_approval",
  "waiting_input",
  "waiting_agents",
  "finalizing",
]);

const labels: Record<AgentSummary["status"], string> = {
  get queued() { return t("排队中"); },
  get running() { return t("执行中"); },
  get waiting_approval() { return t("等待批准"); },
  get waiting_input() { return t("等待回答"); },
  get waiting_agents() { return t("等待子任务"); },
  get finalizing() { return t("收尾中"); },
  get succeeded() { return t("已完成"); },
  get failed() { return t("失败"); },
  get stopped() { return t("已停止"); },
  get canceled() { return t("已取消"); },
  get interrupted() { return t("已中断"); },
};

export function useAgentState(sessionId: string | undefined, ready: boolean) {
  const [state, setState] = useState<CollaborationState>();
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState<string>();

  useEffect(() => {
    setState(undefined);
    setError("");
    if (!sessionId || !ready || typeof window.eidosRuntime?.readAgents !== "function") return;
    let disposed = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = () => {
      const current = ++generation;
      void window.eidosRuntime.readAgents(sessionId).then((value) => {
        if (!disposed && generation === current) {
          setState(value);
          setError("");
        }
      }).catch((cause: unknown) => {
        if (!disposed && generation === current) setError(userFacingError(cause));
      });
    };

    load();
    const unsubscribe = window.eidosRuntime.onNotification((notification) => {
      if (notification.method === "item/delta") return;
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          load();
        }, 250);
      }
    });

    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [sessionId, ready]);

  const stop = async (agent: AgentSummary) => {
    setStopping(agent.id);
    try {
      const value = await window.eidosRuntime.stopAgent(agent.parentRunId, agent.id);
      setState(value);
    } catch (cause) {
      setError(userFacingError(cause));
    } finally {
      setStopping(undefined);
    }
  };

  return { state, error, stopping, stop };
}

export function statusBadgeTone(status: AgentSummary["status"]): "success" | "warning" | "danger" | "neutral" | "active" {
  switch (status) {
    case "running":
    case "finalizing":
    case "queued":
      return "active";
    case "waiting_approval":
    case "waiting_input":
    case "waiting_agents":
      return "warning";
    case "succeeded":
      return "success";
    case "failed":
    case "interrupted":
      return "danger";
    case "stopped":
    case "canceled":
    default:
      return "neutral";
  }
}

export function formatAgentModelDisplay(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  models?: readonly ModelOption[] | undefined,
): { providerName: string; modelName: string; fullDisplay: string; icon?: string | null | undefined } | undefined {
  if (!modelId) return undefined;

  const matched = models?.find(
    (m) =>
      m.id === modelId ||
      m.modelId === modelId ||
      (providerId && m.provider === providerId && (m.id.endsWith(`/${modelId}`) || m.name === modelId)),
  );

  let providerName = "";
  let modelName = "";

  if (matched) {
    if (matched.custom) {
      providerName = matched.custom.providerName || matched.vendor || getProviderName(matched.provider) || t("自定义");
      modelName = matched.custom.name || matched.name;
    } else {
      providerName = getProviderName(matched.provider) || matched.vendor || (providerId ? getProviderName(providerId) : "");
      modelName = matched.name || matched.id;
    }
  } else {
    if (providerId) {
      providerName = getProviderName(providerId);
    }
    modelName = modelId;
  }

  const fullDisplay = providerName ? `${providerName} / ${modelName}` : modelName;
  return { providerName, modelName, fullDisplay, icon: matched?.custom?.icon ?? null };
}

export function formatAgentTooltip(agent: AgentSummary, models?: readonly ModelOption[]): string {
  const roleName = agent.role;
  const parts: string[] = [
    `${agent.taskName} (${roleName} · ${labels[agent.status]})`,
  ];
  const modelDisplay = formatAgentModelDisplay(agent.providerId, agent.modelId, models);
  if (modelDisplay) parts.push(t("模型：{{fullDisplay}}", { fullDisplay: modelDisplay.fullDisplay }));
  if (agent.task?.trim()) {
    parts.push(t("任务描述：{{task}}", { task: agent.task.trim() }));
  }
  if (agent.result?.trim()) {
    parts.push(t("交付成果：{{result}}", { result: agent.result.trim() }));
  }
  const outcome = terminalRunPresentation(agent);
  if (outcome && agent.status !== "succeeded") {
    parts.push(t("结束原因：{{label}}", { label: outcome.label }));
  }
  return parts.join("\n");
}

export function AgentList({
  agents,
  onOpen,
  approvalCounts = {},
  selectedAgentId,
  compact = false,
  models,
}: {
  agents: AgentSummary[];
  onOpen: (agent: AgentSummary) => void;
  approvalCounts?: Readonly<Record<string, number>>;
  selectedAgentId?: string | undefined;
  compact?: boolean;
  models?: readonly ModelOption[] | undefined;
}) {
  return (
    <div className={`agent-list${compact ? " agent-list--compact" : ""}`} role="list">
      {agents.map((agent) => {
        const pendingApprovals = approvalCounts[agent.sessionId] ?? 0;
        const isRunning = active.has(agent.status);
        const isSelected = selectedAgentId === agent.id;
        const tooltip = formatAgentTooltip(agent, models);

        if (compact) {
          return (
            <button
              key={agent.id}
              type="button"
              className={`environment-popover__row agent-list__row agent-list__row--compact${isSelected ? " agent-list__row--selected" : ""}${isRunning ? " agent-list__row--running" : ""}`}
              onClick={() => onOpen(agent)}
              title={tooltip}
              aria-label={`${agent.taskName} · ${agent.role} · ${labels[agent.status]}${pendingApprovals ? t(" · 待审批 {{pendingApprovals}}", { pendingApprovals }) : ""}`}
            >
              <div className="agent-list__row-main">
                <span className={`agent-status-dot agent-status-dot--${agent.status}`} aria-hidden="true" />
                <span className="agent-list__row-name">{agent.taskName}</span>
                <span className={`agent-role-pill agent-role-pill--${agent.baseRole ?? agent.role}`}>
                  {agent.role}
                </span>
              </div>
              <div className="agent-list__row-status">
                <span className={`agent-list__row-status-text agent-list__row-status-text--${statusBadgeTone(agent.status)}`}>
                  {labels[agent.status]}
                </span>
                {pendingApprovals > 0 && (
                  <span className="agent-approval-badge" aria-label={t("待审批 {{pendingApprovals}}", { pendingApprovals })}>
                    {pendingApprovals}
                  </span>
                )}
                <svg className="environment-popover__chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m6 3.5 4.5 4.5L6 12.5" />
                </svg>
              </div>
            </button>
          );
        }

        return (
          <button
            key={agent.id}
            type="button"
            className={`agent-list__row agent-card${isSelected ? " agent-card--selected" : ""}${isRunning ? " agent-card--running" : ""}`}
            onClick={() => onOpen(agent)}
            title={tooltip}
          >
            <div className="agent-card__header">
              <div className="agent-card__identity">
                <span className={`agent-status-dot agent-status-dot--${agent.status}`} aria-hidden="true" />
                <span className="agent-card__name">{agent.taskName}</span>
                <span className={`agent-role-pill agent-role-pill--${agent.baseRole ?? agent.role}`}>
                  {agent.role}
                </span>
              </div>
              <div className="agent-card__status-wrap">
                <span className={`agent-status-pill agent-status-pill--${statusBadgeTone(agent.status)}`}>
                  {labels[agent.status]}{pendingApprovals ? t(" · 待审批 {{pendingApprovals}}", { pendingApprovals }) : ""}
                </span>
                {pendingApprovals > 0 && (
                  <span className="agent-approval-badge" aria-label={t("待审批 {{pendingApprovals}}", { pendingApprovals })}>
                    {pendingApprovals}
                  </span>
                )}
              </div>
            </div>

            {agent.task && (
              <div className="agent-card__body">
                <p className="agent-card__snippet">{agent.task.replace(/\s+/g, " ").trim()}</p>
              </div>
            )}

            <div className="agent-card__footer">
              <span className="agent-card__timestamp">
                {formatItemTime(agent.createdAt)}
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/** The fields a transcript needs; team members supply them without a delegation. */
export type TranscriptSubject = Pick<AgentSummary, "id" | "sessionId" | "runId" | "status" | "createdAt" | "task" | "taskName">;

export function AgentTranscript({
  agent,
  approvals,
  respondingApprovalIds = new Set(),
  respondingKindByApprovalId = {},
  expiredApprovalIds = new Set(),
  errorsByApprovalId = {},
  onApprove,
  onReject,
  onOpenFile,
  onOpenPlan,
  workspaceRoot,
  models,
  showTeamRunMarkers = true,
  refreshNonce = 0,
}: {
  agent: TranscriptSubject;
  approvals: ApprovalRequest[];
  respondingApprovalIds?: ReadonlySet<string>;
  respondingKindByApprovalId?: Readonly<Record<string, "approve" | "reject">>;
  expiredApprovalIds?: ReadonlySet<string>;
  errorsByApprovalId?: Readonly<Record<string, string>>;
  onApprove: (request: ApprovalRequest) => void;
  onReject: (request: ApprovalRequest, feedback?: string) => void;
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenPlan?: (() => void) | undefined;
  workspaceRoot?: string | undefined;
  models?: readonly ModelOption[] | undefined;
  showTeamRunMarkers?: boolean | undefined;
  refreshNonce?: number | undefined;
}) {
  const [snapshot, setSnapshot] = useState<SessionSnapshot>();
  const [error, setError] = useState("");
  const reloadRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
    let disposed = false;
    let reading = false;
    let refreshPending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleLoad = () => {
      if (disposed || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 250);
    };

    const load = async () => {
      if (disposed) return;
      if (reading) {
        refreshPending = true;
        return;
      }
      reading = true;
      refreshPending = false;
      try {
        const latest = await window.eidosRuntime.readSession(agent.sessionId, { itemLimit: 500 });
        if (disposed) return;
        setSnapshot((previous) => previous ?? latest);
        const pages: Item[][] = [latest.items];
        const runs = new Map(latest.runs.map((run) => [run.id, run]));
        let compactions = latest.contextCompactions ?? [];
        let retries = latest.modelRetries ?? [];
        const visited = new Set<string>();
        let cursor = latest.previousItemId;
        while (cursor && !disposed) {
          if (visited.has(cursor)) throw new Error(t("更早的执行记录暂时无法读取。"));
          visited.add(cursor);
          const page = await window.eidosRuntime.readSession(agent.sessionId, {
            itemLimit: 500,
            beforeItemId: cursor,
          });
          pages.push(page.items);
          compactions = mergeContextCompactions(compactions, page.contextCompactions);
          retries = mergeModelRetries(retries, page.modelRetries);
          for (const run of page.runs) runs.set(run.id, run);
          cursor = page.previousItemId;
        }
        if (disposed) return;
        const items = new Map(pages.reverse().flat().map((item) => [item.id, item]));
        const complete: SessionSnapshot = {
          ...latest,
          items: [...items.values()],
          runs: [...runs.values()].sort((a, b) => a.createdAt - b.createdAt),
          contextCompactions: compactions,
          modelRetries: retries,
        };
        delete complete.previousItemId;
        setSnapshot(complete);
        setError("");
      } catch (cause) {
        if (!disposed) setError(t("智能体执行记录未能全部加载。{{userFacingError}}", { userFacingError: userFacingError(cause) }));
      } finally {
        reading = false;
        if (refreshPending) scheduleLoad();
      }
    };

    reloadRef.current = () => { void load(); };
    void load();
    const unsubscribe = window.eidosRuntime.onNotification((notification) => {
      if ("sessionId" in notification.params && notification.params.sessionId === agent.sessionId) scheduleLoad();
    });
    return () => {
      disposed = true;
      reloadRef.current = undefined;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [agent.sessionId, agent.runId]);

  useEffect(() => {
    if (refreshNonce > 0) reloadRef.current?.();
  }, [refreshNonce]);

  const childApprovals = useMemo(
    () => approvals.filter((request) => request.sessionId === agent.sessionId),
    [approvals, agent.sessionId],
  );

  const fallbackRun = useMemo<Run>(() => ({
    id: agent.runId,
    sessionId: agent.sessionId,
    status: agent.status,
    allowedActions: active.has(agent.status) ? ["cancel"] : [],
    modelId: "agent-model",
    modelStepCount: 1,
    createdAt: agent.createdAt,
    updatedAt: agent.createdAt,
  }), [agent.runId, agent.sessionId, agent.status, agent.createdAt]);

  const runs = useMemo(() => {
    if (!snapshot?.runs || snapshot.runs.length === 0) return [fallbackRun];
    if (!snapshot.runs.some((run) => run.id === agent.runId)) {
      return [...snapshot.runs, fallbackRun];
    }
    return snapshot.runs;
  }, [snapshot?.runs, fallbackRun, agent.runId]);

  const displayItems = useMemo(() => {
    const rawItems = snapshot?.items ?? [];
    const hasUserMsg = rawItems.some((item) => item.kind === "user_message");
    const items: Item[] = hasUserMsg
      ? rawItems.map((item) => {
          if (item.kind === "user_message" && item.content) {
            const cleaned = item.content.replace(/^(?:Delegated task from the parent agent|User instruction to this agent)[^\n]*\n\n/, "");
            return cleaned !== item.content ? { ...item, content: cleaned } : item;
          }
          return item;
        })
      : [
          {
            id: `mission-${agent.id}`,
            sessionId: agent.sessionId,
            runId: agent.runId,
            kind: "user_message" as const,
            ordinal: 0,
            status: "completed" as const,
            content: agent.task,
            createdAt: agent.createdAt,
          },
          ...rawItems,
        ];
    return items;
  }, [snapshot?.items, agent.id, agent.sessionId, agent.runId, agent.task, agent.createdAt]);

  return (
    <section className="agent-transcript" aria-label={t("智能体执行记录")}>
      {childApprovals.length > 0 && (
        <div className="agent-transcript__approvals">
          <h3>{t("来自智能体：{{taskName}} 的审批", { taskName: agent.taskName })}</h3>
          {childApprovals.map((request) => {
            const run = runs.find((entry) => entry.id === request.runId) ?? fallbackRun;
            return run ? (
              <ApprovalComposer
                key={request.id}
                run={run}
                approval={request}
                respondingApprovalIds={respondingApprovalIds}
                respondingKindByApprovalId={respondingKindByApprovalId}
                expiredApprovalIds={expiredApprovalIds}
                errorsByApprovalId={errorsByApprovalId}
                onApprove={onApprove}
                onReject={onReject}
              />
            ) : null;
          })}
        </div>
      )}

      {error && <p className="agent-error-alert" role="alert">{error}</p>}

      <div className="agent-transcript__feed-wrapper">
        <ExecutionFeed
          items={displayItems}
          contextCompactions={snapshot?.contextCompactions}
          modelRetries={snapshot?.modelRetries}
          runs={runs}
          models={models}
          approvals={childApprovals}
          onOpenFile={onOpenFile}
          onOpenPlan={onOpenPlan}
          workspaceRoot={workspaceRoot ?? ""}
          allowFeedback={false}
          allowRegenerate={false}
          allowEditResend={false}
          showTeamRunMarkers={showTeamRunMarkers}
        />
      </div>
    </section>
  );
}

export function AgentWorkspacePanel({
  agents,
  agentId,
  error,
  stopping,
  onOpen,
  onStop,
  approvals,
  respondingApprovalIds = new Set(),
  respondingKindByApprovalId = {},
  expiredApprovalIds = new Set(),
  errorsByApprovalId = {},
  onApprove,
  onReject,
  onOpenFile,
  onOpenPlan,
  workspaceRoot,
  onBackToList,
  expanded = false,
  models,
}: {
  agents: AgentSummary[];
  agentId: string | undefined;
  error: string;
  stopping: string | undefined;
  onOpen: (agent: AgentSummary) => void;
  onStop: (agent: AgentSummary) => void;
  approvals: ApprovalRequest[];
  respondingApprovalIds?: ReadonlySet<string>;
  respondingKindByApprovalId?: Readonly<Record<string, "approve" | "reject">>;
  expiredApprovalIds?: ReadonlySet<string>;
  errorsByApprovalId?: Readonly<Record<string, string>>;
  onApprove: (request: ApprovalRequest) => void;
  onReject: (request: ApprovalRequest, feedback?: string) => void;
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenPlan?: (() => void) | undefined;
  workspaceRoot?: string | undefined;
  onBackToList?: (() => void) | undefined;
  expanded?: boolean | undefined;
  models?: readonly ModelOption[] | undefined;
}) {
  const [filter, setFilter] = useState<"all" | "active" | "approvals" | "completed">("all");
  const [fetchedModels, setFetchedModels] = useState<ModelOption[]>([]);

  useEffect(() => {
    if (models && models.length > 0) return;
    if (typeof window.eidosRuntime?.listModels !== "function") return;
    let active = true;
    void window.eidosRuntime.listModels().then(
      (result) => {
        if (active && result.models) setFetchedModels(result.models);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [models]);

  const effectiveModels = models && models.length > 0 ? models : fetchedModels;
  const agent = agents.find((entry) => entry.id === agentId);
  const modelDisplay = formatAgentModelDisplay(agent?.providerId, agent?.modelId, effectiveModels);

  const approvalCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const req of approvals) {
      counts[req.sessionId] = (counts[req.sessionId] ?? 0) + 1;
    }
    return counts;
  }, [approvals]);

  const filteredAgents = useMemo(() => {
    if (filter === "active") return agents.filter((a) => active.has(a.status));
    if (filter === "approvals") return agents.filter((a) => (approvalCounts[a.sessionId] ?? 0) > 0);
    if (filter === "completed") return agents.filter((a) => a.status === "succeeded");
    return agents;
  }, [agents, filter, approvalCounts]);

  const runningCount = useMemo(() => agents.filter((a) => active.has(a.status)).length, [agents]);
  const pendingApprovalCount = useMemo(() => agents.filter((a) => (approvalCounts[a.sessionId] ?? 0) > 0).length, [agents, approvalCounts]);
  const completedCount = useMemo(() => agents.filter((a) => a.status === "succeeded").length, [agents]);

  return (
    <section className="agent-workspace" aria-label={t("智能体工作区")}>
      {error && <AlertBanner tone="error">{error}</AlertBanner>}

      {!agent && (
        <div className="agent-workspace__overview">
          <header className="agent-overview-header">
            <div className="agent-overview-header__title-row">
              <h2>{t("智能体")}</h2>
              <span className="agent-overview-count">{t("{{count}} 个任务", { count: agents.length })}</span>
            </div>

            {agents.length > 0 && (
              <div className="agent-filter-pills" role="tablist" aria-label={t("筛选任务")}>
                <button
                  type="button"
                  className={`agent-filter-pill${filter === "all" ? " agent-filter-pill--active" : ""}`}
                  onClick={() => setFilter("all")}
                >
                  {t("全部 ({{count}})", { count: agents.length })}
                </button>
                {runningCount > 0 && (
                  <button
                    type="button"
                    className={`agent-filter-pill${filter === "active" ? " agent-filter-pill--active" : ""}`}
                    onClick={() => setFilter("active")}
                  >
                    {t("进行中 ({{count}})", { count: runningCount })}
                  </button>
                )}
                {pendingApprovalCount > 0 && (
                  <button
                    type="button"
                    className={`agent-filter-pill agent-filter-pill--warning${filter === "approvals" ? " agent-filter-pill--active" : ""}`}
                    onClick={() => setFilter("approvals")}
                  >
                    {t("待审批 ({{count}})", { count: pendingApprovalCount })}
                  </button>
                )}
                <button
                  type="button"
                  className={`agent-filter-pill${filter === "completed" ? " agent-filter-pill--active" : ""}`}
                  onClick={() => setFilter("completed")}
                >
                  {t("已完成{{value}}", { value: completedCount > 0 ? ` (${completedCount})` : "" })}
                </button>
              </div>
            )}
          </header>

          {agents.length === 0 ? (
            <EmptyState
              className="agent-empty-state"
              icon={
                <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <circle cx="9" cy="10" r="1.5" />
                  <circle cx="15" cy="10" r="1.5" />
                  <path d="M8 15h8" />
                </svg>
              }
              title={t("暂无智能体任务")}
              description={t("主任务派生的通用任务 Default、调查 Explorer 和工作 Worker 会汇总在此处。子任务继承父任务的权限和普通工具。")}
            />
          ) : (
            <AgentList
              agents={filteredAgents}
              onOpen={onOpen}
              approvalCounts={approvalCounts}
              selectedAgentId={agentId}
              models={effectiveModels}
            />
          )}
        </div>
      )}

      {agent && (
        <article className="agent-detail-view">
          <header className={`agent-detail-header${expanded ? " agent-detail-header--expanded" : ""}`}>
            <div className="agent-detail-header__main">
              {onBackToList && (
                <button
                  type="button"
                  className="agent-detail-back-btn"
                  aria-label={t("返回智能体列表")}
                  onClick={onBackToList}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M10 3.5L5.5 8l4.5 4.5" />
                  </svg>
                  <span>{t("全部")}</span>
                </button>
              )}

              <div className="agent-heading__name-wrap" title={agent.taskName}>
                <span className={`agent-status-dot agent-status-dot--${agent.status}`} aria-hidden="true" />
                {expanded && <strong>{agent.taskName}</strong>}
                <span
                  className={`agent-role-pill agent-role-pill--${agent.baseRole ?? agent.role}${expanded ? " agent-role-pill--expanded" : ""}`}
                  title={modelDisplay
                    ? t("模式：{{role}} · 模型：{{fullDisplay}}", { role: agent.role, fullDisplay: modelDisplay.fullDisplay })
                    : t("模式：{{role}}", { role: agent.role })}
                >
                  <span className="agent-role-pill__role">{agent.role}</span>
                  {modelDisplay && (
                    <>
                      <span className="agent-role-pill__ellipsis" aria-hidden="true">…</span>
                      <span className="agent-role-pill__details">
                        <span className="agent-role-pill__sep">·</span>
                        <span className="agent-role-pill__model">
                          {modelDisplay.fullDisplay}
                        </span>
                      </span>
                    </>
                  )}
                </span>
              </div>
            </div>

            <div className="agent-heading__actions">
              {formatAgentUsage(agent) && <span className="agent-usage">{formatAgentUsage(agent)}</span>}
              <span className={`agent-status-pill agent-status-pill--${statusBadgeTone(agent.status)}`}>
                {labels[agent.status]}
              </span>

              {active.has(agent.status) && (
                <button
                  type="button"
                  className={`agent-stop-button${stopping === agent.id ? " agent-stop-button--stopping" : ""}`}
                  disabled={stopping === agent.id}
                  onClick={() => onStop(agent)}
                  aria-label={stopping === agent.id ? t("停止中…") : t("停止")}
                  title={stopping === agent.id ? t("正在停止智能体…") : t("停止智能体")}
                >
                  {stopping === agent.id ? (
                    <span className="agent-stop-button__spinner" aria-hidden="true" />
                  ) : (
                    <svg
                      viewBox="0 0 16 16"
                      width="10"
                      height="10"
                      fill="currentColor"
                      aria-hidden="true"
                      className="agent-stop-button__icon"
                    >
                      <rect x="3" y="3" width="10" height="10" rx="2" />
                    </svg>
                  )}
                  <span className="agent-stop-button__text">
                    {stopping === agent.id ? t("停止中…") : t("停止")}
                  </span>
                </button>
              )}
            </div>
          </header>

          <AgentTranscript
            key={agent.runId}
            agent={agent}
            approvals={approvals}
            respondingApprovalIds={respondingApprovalIds}
            respondingKindByApprovalId={respondingKindByApprovalId}
            expiredApprovalIds={expiredApprovalIds}
            errorsByApprovalId={errorsByApprovalId}
            onApprove={onApprove}
            onReject={onReject}
            onOpenFile={onOpenFile}
            onOpenPlan={onOpenPlan}
            workspaceRoot={workspaceRoot}
            models={effectiveModels}
          />
          <AgentChangesView agent={agent} />
          <AgentMessageComposer key={agent.id} agent={agent} />
        </article>
      )}
    </section>
  );
}
