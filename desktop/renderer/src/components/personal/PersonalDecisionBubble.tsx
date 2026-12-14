import { useEffect, useState, type ReactNode } from "react";
import type { ApprovalRequest, Run } from "../../../../shared/domain-contracts.js";
import type { PersonalWork } from "../../../../shared/personal.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "../../app/useApprovalController.js";
import { usePlanningState } from "../../app/usePlanningState.js";
import { AlertBanner } from "../AlertBanner.js";
import { ClarificationComposer } from "../ClarificationComposer.js";
import { StatusBadge } from "../StatusBadge.js";
import { ToastContainer } from "../ToastContainer.js";
import { ToolTextView } from "../ToolTextView.js";
import { CheckTinyIcon } from "./PersonalIcons.js";
import {
  personalApprovalKindLabel,
  personalApprovalTitle,
  personalApprovalWarning,
  personalWorkStatusLabel,
  personalWorkTitle,
} from "./personal-helpers.js";

export interface BubbleSlipOption {
  id: string;
  title: string;
  ariaLabel?: string | undefined;
  description?: string | undefined;
  selected?: boolean | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  icon?: ReactNode;
  onClick: () => void;
}

/**
 * Unified Image 6 -> Image 7 in-bubble action slips:
 * dashed subtle border at rest, crisp solid border with check indicator once chosen.
 */
export function PersonalBubbleSlips({
  options,
  className = "",
}: {
  options: readonly BubbleSlipOption[];
  className?: string;
}) {
  if (!options.length) return null;
  return (
    <div className={`personal-slips${className ? ` ${className}` : ""}`}>
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className={[
            "personal-slip",
            opt.selected ? (opt.danger ? "is-selected-danger" : "is-selected") : "",
            opt.danger && !opt.selected ? "is-danger" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          disabled={opt.disabled || opt.loading}
          aria-label={opt.ariaLabel}
          aria-pressed={opt.selected || undefined}
          onClick={opt.onClick}
        >
          <span className="personal-slip-body">
            <span className="personal-slip-title">
              {opt.icon && (
                <span className="personal-slip-icon" aria-hidden="true">
                  {opt.icon}
                </span>
              )}
              <span>{opt.loading ? `${opt.title}…` : opt.title}</span>
            </span>
            {opt.description && <span className="personal-slip-desc">{opt.description}</span>}
          </span>
          <span className="personal-slip-check" aria-hidden="true">
            <CheckTinyIcon width={11} height={11} />
          </span>
        </button>
      ))}
    </div>
  );
}

export function approvalScopeText(request: ApprovalRequest) {
  if (request.grantScope === "session") return "允许当前会话后续沿用该权限";
  return request.grantScope === "run" ? "允许本次并在当前活动内沿用该权限" : "仅允许这一次操作继续执行";
}

export function ApprovalDetailSnippet({ approval }: { approval: ApprovalRequest }) {
  if (approval.kind === "file_change") {
    return (
      <div className="personal-bubble-cmd-wrap">
        {approval.diffHash ? (
          <ToolTextView
            key={approval.diffHash}
            sessionId={approval.sessionId}
            toolCallId={approval.toolCallId}
            field="diff"
            sha256={approval.diffHash}
            totalBytes={approval.diffBytes!}
          />
        ) : (
          <pre className="personal-bubble-cmd" aria-label="文件变更内容">
            {approval.diff}
          </pre>
        )}
      </div>
    );
  }
  if (approval.kind === "command_execution") {
    const scopeText = approval.remoteTarget
      ? `SSH · ${approval.remoteTarget.name}`
      : approval.executionMode === "unsandboxed"
        ? "沙盒外执行"
        : approval.executionMode === "expanded_sandbox"
          ? "扩展沙盒权限"
          : "默认沙盒";
    return (
      <div className="personal-bubble-cmd-wrap">
        <pre className="personal-bubble-cmd" aria-label="完整命令">
          {approval.command}
        </pre>
        <div className="personal-bubble-cmd-meta">
          <span>{approval.cwd === "." ? "当前工作区" : approval.cwd}</span>
          <span>{scopeText}</span>
        </div>
      </div>
    );
  }
  if (approval.kind === "permission_request") {
    const items: string[] = [];
    if (approval.permissions.network?.enabled) items.push("允许网络访问");
    for (const fs of approval.permissions.fileSystem ?? []) {
      items.push(`${fs.access} ${fs.path}`);
    }
    return (
      <div className="personal-bubble-cmd-wrap">
        {approval.command && (
          <pre className="personal-bubble-cmd" aria-label="相关命令">
            {approval.command}
          </pre>
        )}
        {(items.length > 0 || approval.reason) && (
          <div className="personal-bubble-cmd-meta">
            <span>{items.join(" · ") || approval.reason}</span>
          </div>
        )}
      </div>
    );
  }
  if (approval.kind === "network_access") {
    return (
      <div className="personal-bubble-cmd-wrap">
        <pre className="personal-bubble-cmd">{approval.target}</pre>
        <div className="personal-bubble-cmd-meta">
          <span>允许访问：{approval.hosts.join("、")}</span>
          <span>{approval.toolName}</span>
        </div>
      </div>
    );
  }
  if (approval.kind === "browser_access") {
    return (
      <div className="personal-bubble-cmd-wrap">
        <div className="personal-bubble-cmd-meta">
          <span>{approval.profile === "user" ? "日常 Google Chrome" : "Eidos 专用 Chrome"}</span>
          <span>{approval.toolName}</span>
        </div>
        <pre className="personal-bubble-cmd">{JSON.stringify(approval.arguments, null, 2)}</pre>
      </div>
    );
  }
  return (
    <div className="personal-bubble-cmd-wrap">
      <div className="personal-bubble-cmd-meta">
        <span>{approval.toolName}</span>
        <span>{approval.provenance.serverId ?? approval.provenance.sourceId}</span>
      </div>
      <pre className="personal-bubble-cmd">{JSON.stringify(approval.arguments, null, 2)}</pre>
    </div>
  );
}

export function PersonalPendingDecision({
  work,
  ready,
  approval,
  approvals,
  onOpenSession,
  onOpenApprovalsTab,
  onRefresh,
}: {
  work: PersonalWork;
  ready: boolean;
  approval: ApprovalControllerState;
  approvals: ApprovalControllerActions;
  onOpenSession: (sessionId: string) => void;
  onOpenApprovalsTab: () => void;
  onRefresh: () => void;
}) {
  const request = approval.approvals.find((item) => item.runId === work.runId);
  const [run, setRun] = useState<Run>();
  const [showFeedback, setShowFeedback] = useState(false);
  const [feedback, setFeedback] = useState("");
  const question = usePlanningState(work.pendingInput || work.status === "waiting_input" ? work.sessionId : undefined, ready);

  useEffect(() => {
    setFeedback("");
    setShowFeedback(false);
  }, [request?.id]);

  useEffect(() => {
    if (!ready || !request) {
      setRun(undefined);
      return;
    }
    let live = true;
    void window.eidosRuntime.readSession(work.sessionId, { itemLimit: 1 }).then(
      (snapshot) => {
        if (live) setRun(snapshot.runs.find((item) => item.id === request.runId));
      },
      () => {
        if (live) setRun(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [request, ready, work.sessionId]);

  const showLiveApproval = Boolean(
    ready && run && run.id === work.runId && request && work.status === "waiting_approval",
  );

  if (showLiveApproval && request && run) {
    const isExpired = Boolean(approval.expiredApprovalIds?.has(request.id));
    const localError = approval.errorsByApprovalId?.[request.id];
    const isResponding = Boolean(approval.respondingApprovalIds?.has(request.id));
    const isApproving = isResponding && approval.respondingKindByApprovalId?.[request.id] === "approve";
    const isRejecting = isResponding && approval.respondingKindByApprovalId?.[request.id] === "reject";
    const isDangerous = request.requiresHumanConfirmation === true;
    const isUnsandboxed =
      (request.kind === "command_execution" && request.executionMode === "unsandboxed") ||
      (request.kind === "file_change" && request.sandboxPermissions === "require_escalated");
    const canApprove =
      !isExpired &&
      (run.allowedActions?.includes("approve") || Boolean(request.reviewFallback) || isDangerous) &&
      !isResponding;
    const canReject =
      !isExpired &&
      (run.allowedActions?.includes("reject") || Boolean(request.reviewFallback) || isDangerous) &&
      !isResponding;
    const warning = personalApprovalWarning(request);

    return (
      <section className="personal-turn-group personal-turn-group--agent" aria-label={`待审批 · ${work.title}`}>
        <div className="personal-bubble-row">
          <div
            className={[
              "personal-bubble personal-bubble--agent personal-bubble--wide personal-bubble--decision",
              isDangerous || isUnsandboxed ? "personal-bubble--danger" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            <div className="personal-decision-head">
              <strong className="personal-decision-title">{personalApprovalTitle(request)}</strong>
              <StatusBadge tone={isExpired ? "neutral" : isDangerous || isUnsandboxed ? "danger" : "warning"}>
                {isExpired ? "审批已失效" : personalApprovalKindLabel(request.kind, request)}
              </StatusBadge>
            </div>
            {request.reviewFallback && (
              <AlertBanner tone="warning" className="personal-decision-alert">
                {request.reviewFallback} 可在此手动决定。
              </AlertBanner>
            )}
            {warning && (
              <AlertBanner tone={isDangerous ? "error" : "warning"} className="personal-decision-alert">
                {warning}
              </AlertBanner>
            )}
            <ApprovalDetailSnippet approval={request} />
            {localError && (
              <ToastContainer
                toasts={[
                  {
                    id: `personal-approval-error-${request.id}-${localError}`,
                    message: localError,
                    type: "error",
                    duration: 4000,
                  },
                ]}
              />
            )}
            {showFeedback && (
              <div className="personal-reject-feedback">
                <input
                  type="text"
                  className="personal-inline-input"
                  aria-label="拒绝原因（可选）"
                  placeholder="输入拒绝原因或替代要求，按 Enter 提交拒绝…"
                  maxLength={4000}
                  disabled={!canReject}
                  autoFocus
                  value={feedback}
                  onChange={(event) => setFeedback(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canReject) {
                      event.preventDefault();
                      void approvals.reject(request, feedback.trim() || undefined);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setShowFeedback(false);
                    }
                  }}
                />
              </div>
            )}
            <PersonalBubbleSlips
              options={[
                {
                  id: "approve",
                  title: isDangerous ? "允许并执行" : "批准",
                  ariaLabel: isDangerous ? "允许并执行" : "批准",
                  description: approvalScopeText(request),
                  disabled: !canApprove,
                  loading: isApproving,
                  danger: isDangerous,
                  onClick: () => void approvals.approve(request),
                },
                {
                  id: "reject",
                  title: "拒绝",
                  ariaLabel: "拒绝",
                  description: feedback.trim() ? `附带说明：${feedback.trim()}` : "不执行这一步，由助理改用其他方案",
                  disabled: !canReject,
                  loading: isRejecting,
                  onClick: () => void approvals.reject(request, feedback.trim() || undefined),
                },
              ]}
            />
            <div className="personal-slip-hint">
              <span>请直接点击上方选项，聊天回复不会自动批准</span>
              <span className="personal-slip-links">
                <button
                  type="button"
                  className="personal-slip-link"
                  disabled={!canReject}
                  onClick={() => setShowFeedback((value) => !value)}
                >
                  {showFeedback ? "收起说明" : "附带原因"}
                </button>
                <button type="button" className="personal-slip-link" onClick={onOpenApprovalsTab}>
                  全部审批
                </button>
                <button type="button" className="personal-slip-link" onClick={() => onOpenSession(work.sessionId)}>
                  查看过程
                </button>
              </span>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (question.pendingQuestion?.runId === work.runId && question.pendingQuestion) {
    return (
      <section className="personal-turn-group personal-turn-group--agent" aria-label={`待回答 · ${work.title}`}>
        <div className="personal-bubble-row">
          <div className="personal-bubble personal-bubble--agent personal-bubble--wide personal-bubble--clarification">
            <ClarificationComposer
              key={question.pendingQuestion.id}
              request={question.pendingQuestion}
              ready={ready}
              onSaved={() => {
                question.refresh();
                onRefresh();
              }}
            />
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="personal-turn-group personal-turn-group--agent" aria-label={`待处理 · ${work.title}`}>
      <div className="personal-bubble-row">
        <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
          <p>
            「{personalWorkTitle(work)}」当前状态为「{personalWorkStatusLabel(work)}」，可以在完整过程里查看详情。
          </p>
          <PersonalBubbleSlips
            options={[
              {
                id: "inspect",
                title: "查看过程",
                description: "打开对应会话查看完整执行记录",
                onClick: () => onOpenSession(work.sessionId),
              },
            ]}
          />
        </div>
      </div>
    </section>
  );
}
