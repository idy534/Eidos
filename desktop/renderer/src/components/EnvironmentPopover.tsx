import type { RefObject } from "react";

import type { AgentSummary } from "../../../shared/collaboration.generated.js";
import type { BackgroundTaskSummary } from "../../../shared/background-tasks.js";
import type { PlanDocument } from "../../../shared/planning.generated.js";
import type { ModelOption } from "../contracts.js";
import { AgentList } from "./AgentPanel.js";
import { BackgroundTaskRows, isRunning, useNow } from "./BackgroundTasks.js";
import { Button, Spinner } from "./Button.js";
import { LocalIcon, WorktreeIcon } from "./ExecutionModeIcons.js";
import { OutputContent, type TurnArtifact } from "./TurnResults.js";
import { t } from "../../../shared/i18n/index.js";

export interface EnvironmentPopoverProps {
  popoverRef: RefObject<HTMLDetailsElement | null>;
  open: boolean;
  onToggle: () => void;
  pendingAgentApprovals: number;
  outputArtifacts: TurnArtifact[];
  outputLoading: boolean;
  outputError?: string | undefined;
  plans: readonly PlanDocument[];
  onOpenPlan: () => void;
  agents: AgentSummary[];
  agentsError?: string | undefined;
  agentApprovalCounts: Readonly<Record<string, number>>;
  models?: readonly ModelOption[] | undefined;
  onOpenAgent: (agent: AgentSummary) => void;
  backgroundTasks?: readonly BackgroundTaskSummary[] | undefined;
  onOpenBackgroundTask?: ((toolCallId?: string) => void) | undefined;
  hasGit: boolean;
  isLocal: boolean;
  branch: string | null;
  head?: string | undefined;
  compareRef: string;
  additions: number;
  deletions: number;
  conflictCount: number;
  handoffDisabled: boolean;
  handoffBusy: boolean;
  onHandoff: () => void;
  onOpenReview: () => void;
  onOpenGitWorkflow: () => void;
  /** A commit or push job is running in the background for this Session. */
  gitWorkflowBusy?: boolean | undefined;
}

/** Header trigger and floating summary panel for session outputs, plans, agents, and Git state. */
export function EnvironmentPopover({
  popoverRef,
  open,
  onToggle,
  pendingAgentApprovals,
  outputArtifacts,
  outputLoading,
  outputError,
  plans = [],
  onOpenPlan,
  agents,
  agentsError,
  agentApprovalCounts,
  models,
  onOpenAgent,
  backgroundTasks = [],
  onOpenBackgroundTask,
  hasGit,
  isLocal,
  branch,
  head,
  compareRef,
  additions,
  deletions,
  conflictCount,
  handoffDisabled,
  handoffBusy,
  onHandoff,
  onOpenReview,
  onOpenGitWorkflow,
  gitWorkflowBusy = false,
}: EnvironmentPopoverProps) {
  const showOutputs = outputArtifacts.length > 0 || outputLoading || Boolean(outputError);
  const showPlan = plans.length > 0;
  const showAgents = agents.length > 0 || Boolean(agentsError);
  // Running commands, then the two most recent finished ones.
  const runningTasks = backgroundTasks.filter(isRunning);
  const shownTasks = [...runningTasks, ...backgroundTasks.filter((task) => !isRunning(task)).slice(0, 2)];
  const showTasks = shownTasks.length > 0 && onOpenBackgroundTask !== undefined;
  const now = useNow(open && runningTasks.length > 0);
  const showEmpty = !showOutputs && !showPlan && !showAgents && !showTasks && !hasGit;
  const cleanDiff = additions === 0 && deletions === 0 && conflictCount === 0;
  const detachedLabel = t("分离状态 @ {{head}}", { head: (head ?? "").slice(0, 7) });

  return (
    <div className="workspace-header-tools">
      <details
        ref={popoverRef}
        className="environment-popover"
        open={open}
      >
        <summary
          className="icon-button"
          role="button"
          aria-label={pendingAgentApprovals > 0 ? t("环境信息，{{pendingAgentApprovals}} 条子任务待审批", { pendingAgentApprovals }) : t("环境信息")}
          onClick={(event) => {
            event.preventDefault();
            onToggle();
          }}
        >
          <svg viewBox="0 0 20 20" data-icon="environment" aria-hidden="true">
            <circle cx="4.5" cy="5" r="1.5" />
            <circle cx="4.5" cy="10" r="1.5" />
            <circle cx="4.5" cy="15" r="1.5" />
            <path d="M9 5h7M9 10h7M9 15h7" />
          </svg>
          {pendingAgentApprovals > 0 && (
            <span className="agent-approval-badge" aria-hidden="true">{pendingAgentApprovals}</span>
          )}
          {pendingAgentApprovals === 0 && runningTasks.length > 0 && (
            <span className="environment-popover__running-dot" aria-hidden="true" />
          )}
        </summary>
        <section
          className="environment-popover__panel"
          aria-label={t("环境信息预览")}
          hidden={!open}
        >
          <header className="environment-popover__header">
            <h2>{t("环境信息")}</h2>
            {pendingAgentApprovals > 0 && (
              <span className="environment-popover__header-badge">{t("{{pendingAgentApprovals}} 待审批", { pendingAgentApprovals })}</span>
            )}
          </header>
          <div className="environment-popover__body">
            <OutputContent
              artifacts={outputArtifacts}
              loading={outputLoading}
              error={outputError}
            />
            {showPlan && (
              <section className="environment-popover__section" aria-label={t("计划")}>
                <div className="environment-popover__eyebrow">
                  <span className="environment-popover__eyebrow-label">{t("计划")}</span>
                  {plans.length > 1 && (
                    <span className="environment-popover__count">{plans.length}</span>
                  )}
                </div>
                <button
                  type="button"
                  className="environment-popover__row environment-popover__row--plan"
                  onClick={onOpenPlan}
                >
                  <span className="environment-popover__row-leading">
                    <span className="environment-popover__icon-chip environment-popover__icon-chip--plan" aria-hidden="true">
                      <PlanLightbulbIcon />
                    </span>
                    <span className="environment-popover__row-title plan-title">{plans[0]?.title ?? t("计划")}</span>
                  </span>
                  <span className="environment-popover__row-trailing">
                    <PopoverChevronIcon />
                  </span>
                </button>
              </section>
            )}
            {showAgents && (
              <section className="environment-popover__section" aria-label={t("智能体")}>
                <div className="environment-popover__eyebrow">
                  <span className="environment-popover__eyebrow-label">{t("智能体")}</span>
                  <span className="environment-popover__eyebrow-meta">
                    {pendingAgentApprovals > 0 && (
                      <span className="environment-popover__approval-pill">{t("待审批 {{pendingAgentApprovals}}", { pendingAgentApprovals })}</span>
                    )}
                    {agents.length > 0 && (
                      <span className="environment-popover__count">{agents.length}</span>
                    )}
                  </span>
                </div>
                {agentsError && (
                  <div className="environment-popover__status environment-popover__status--error" role="alert">
                    {agentsError}
                  </div>
                )}
                {agents.length > 0 && (
                  <AgentList
                    agents={agents}
                    onOpen={onOpenAgent}
                    approvalCounts={agentApprovalCounts}
                    models={models}
                    compact
                  />
                )}
              </section>
            )}
            {showTasks && (
              <section className="environment-popover__section" aria-label={t("后台任务")}>
                <div className="environment-popover__eyebrow">
                  <span className="environment-popover__eyebrow-label">{t("后台任务")}</span>
                  <span className="environment-popover__eyebrow-meta">
                    <span className="environment-popover__count">{backgroundTasks.length}</span>
                  </span>
                </div>
                <BackgroundTaskRows
                  tasks={shownTasks}
                  now={now}
                  onOpen={(task) => onOpenBackgroundTask?.(task.toolCallId)}
                  compact
                />
              </section>
            )}
            {hasGit && (
              <section className="environment-popover__section environment-popover__git" aria-label={t("工作环境与变更")}>
                <div className="environment-popover__workspace-card">
                  <div className="environment-popover__workspace-top">
                    <span className="environment-popover__workspace-mode">
                      {isLocal ? <LocalIcon size={16} /> : <WorktreeIcon size={16} />}
                      <span>{isLocal ? t("本地") : t("本地工作树")}</span>
                    </span>
                    <Button
                      variant="secondary"
                      size="small"
                      className="environment-popover__switch-btn"
                      disabled={handoffDisabled}
                      loading={handoffBusy}
                      onClick={onHandoff}
                    >
                      {t("更改工作环境")}
                    </Button>
                  </div>
                  <div className="environment-popover__branch">
                    <GitBranchIcon />
                    {branch ? (
                      <span className="environment-popover__branch-source" title={branch}>
                        {branch}
                      </span>
                    ) : (
                      <span className="environment-popover__branch-detached" title={detachedLabel}>
                        {detachedLabel}
                      </span>
                    )}
                    <span className="environment-popover__branch-arrow" aria-hidden="true">→</span>
                    <span className="environment-popover__branch-target" title={compareRef}>
                      {compareRef}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="environment-popover__row environment-popover__changes-row"
                  onClick={onOpenReview}
                >
                  <span className="environment-popover__row-leading">
                    <span className="environment-popover__icon-chip environment-popover__icon-chip--diff" aria-hidden="true">
                      <GitDiffIcon />
                    </span>
                    <span className="environment-popover__row-title">{t("变更")}</span>
                    {conflictCount > 0 && (
                      <span className="environment-popover__conflict-pill">{t("{{count}} 冲突", { count: conflictCount })}</span>
                    )}
                  </span>
                  <span className="environment-popover__row-trailing">
                    <span
                      className={`git-line-summary${cleanDiff ? " git-line-summary--clean" : ""}`}
                      aria-label={t("修改行数")}
                    >
                      <ins>+{additions}</ins>
                      <del>-{deletions}</del>
                    </span>
                    <PopoverChevronIcon />
                  </span>
                </button>
              </section>
            )}
            {showEmpty && (
              <div className="environment-popover__empty">
                <EmptyEnvironmentIcon />
                <p>{t("当前会话暂无环境项")}</p>
              </div>
            )}
          </div>
          {hasGit && (
            <footer className="environment-popover__footer">
              <button
                type="button"
                className="environment-popover__footer-btn"
                aria-busy={gitWorkflowBusy || undefined}
                onClick={onOpenGitWorkflow}
              >
                {gitWorkflowBusy ? <Spinner /> : <GitCommitIcon />}
                <span>{t("提交或推送")}</span>
              </button>
            </footer>
          )}
        </section>
      </details>
    </div>
  );
}

function PopoverChevronIcon() {
  return (
    <svg
      className="environment-popover__chevron"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 3.5 4.5 4.5L6 12.5" />
    </svg>
  );
}

function PlanLightbulbIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2a4.5 4.5 0 0 0-3 7.8V11.5a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1V9.8A4.5 4.5 0 0 0 8 2z" />
      <path d="M6.5 14h3" />
    </svg>
  );
}

function GitBranchIcon() {
  return (
    <svg className="environment-popover__branch-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="6" r="1.5" />
      <path d="M4.5 5v6M11.5 7.5c0 2-2 2.5-7 2.5" />
    </svg>
  );
}

function GitDiffIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
      <path d="M8 5.25v3.5M6.25 7h3.5M6.25 10.75h3.5" />
    </svg>
  );
}

function GitCommitIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.5" />
      <path d="M2 8h3.5M10.5 8H14" />
    </svg>
  );
}

function EmptyEnvironmentIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="13" height="11" rx="2.5" opacity="0.65" />
      <path d="M7 9.5h6M7 12.5h4" opacity="0.65" />
    </svg>
  );
}
