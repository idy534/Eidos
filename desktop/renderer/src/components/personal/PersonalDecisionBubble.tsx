import { useEffect, useState, type ReactNode } from "react";
import type { ApprovalRequest, Run } from "../../../../shared/domain-contracts.js";
import type { PersonalWork } from "../../../../shared/personal.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "../../app/useApprovalController.js";
import { usePlanningState } from "../../app/usePlanningState.js";
import { AlertBanner } from "../AlertBanner.js";
import { ApprovalContent } from "../ApprovalComposer.js";
import { ClarificationComposer } from "../ClarificationComposer.js";
import { StatusBadge } from "../StatusBadge.js";
import { ToastContainer } from "../ToastContainer.js";
import { CheckTinyIcon } from "./PersonalIcons.js";
import {
  personalApprovalKindLabel,
  personalApprovalTitle,
  personalApprovalWarning,
  personalWorkStatusLabel,
  personalWorkTitle,
} from "./personal-helpers.js";
import { t } from "../../../../shared/i18n/index.js";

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

function approvalScopeText(request: ApprovalRequest) {
  if (request.grantScope === "session") return t("允许当前会话后续沿用该权限");
  return request.grantScope === "run" ? t("允许本次并在当前活动内沿用该权限") : t("仅允许这一次操作继续执行");
}

export function PersonalPendingDecision({
  work,
  request,
  ready,
  approval,
  approvals,
  onOpenSession,
  onOpenApprovalsTab,
  onRefresh,
}: {
  work: PersonalWork;
  /** The work's own pending request, or one from a helper it started. */
  request: ApprovalRequest | undefined;
  ready: boolean;
  approval: ApprovalControllerState;
  approvals: ApprovalControllerActions;
  onOpenSession: (sessionId: string) => void;
  onOpenApprovalsTab: () => void;
  onRefresh: () => void;
}) {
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
    void window.eidosRuntime.readSession(request.sessionId, { itemLimit: 1 }).then(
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
  }, [request, ready]);

  if (ready && request && run?.id === request.runId) {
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
      <section className="personal-turn-group personal-turn-group--agent" aria-label={t("待审批 · {{title}}", { title: work.title })}>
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
                {isExpired ? t("审批已失效") : personalApprovalKindLabel(request.kind, request)}
              </StatusBadge>
            </div>
            {request.reviewFallback && (
              <AlertBanner tone="warning" className="personal-decision-alert">
                {t("{{reviewFallback}} 可在此手动决定。", { reviewFallback: request.reviewFallback })}
              </AlertBanner>
            )}
            {warning && (
              <AlertBanner tone={isDangerous ? "error" : "warning"} className="personal-decision-alert">
                {warning}
              </AlertBanner>
            )}
            <div className="personal-approval-content">
              <ApprovalContent approval={request} />
            </div>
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
                  aria-label={t("拒绝原因（可选）")}
                  placeholder={t("输入拒绝原因或替代要求，按 Enter 提交拒绝…")}
                  maxLength={4000}
                  disabled={!canReject}
                  autoFocus
                  value={feedback}
                  onChange={(event) => setFeedback(event.target.value)}
                  onKeyDown={(event) => {
                    // Enter that picks an input method candidate must not send the refusal.
                    if (event.nativeEvent.isComposing) return;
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
                  title: isDangerous ? t("允许并执行") : t("批准"),
                  ariaLabel: isDangerous ? t("允许并执行") : t("批准"),
                  description: approvalScopeText(request),
                  disabled: !canApprove,
                  loading: isApproving,
                  danger: isDangerous,
                  onClick: () => void approvals.approve(request),
                },
                {
                  id: "reject",
                  title: t("拒绝"),
                  ariaLabel: t("拒绝"),
                  description: feedback.trim() ? t("附带说明：{{feedback}}", { feedback: feedback.trim() }) : t("不执行这一步，由助理改用其他方案"),
                  disabled: !canReject,
                  loading: isRejecting,
                  onClick: () => void approvals.reject(request, feedback.trim() || undefined),
                },
              ]}
            />
            <div className="personal-slip-hint">
              <span>{t("请直接点击上方选项，聊天回复不会自动批准")}</span>
              <span className="personal-slip-links">
                <button
                  type="button"
                  className="personal-slip-link"
                  disabled={!canReject}
                  onClick={() => setShowFeedback((value) => !value)}
                >
                  {showFeedback ? t("收起说明") : t("附带原因")}
                </button>
                <button type="button" className="personal-slip-link" onClick={onOpenApprovalsTab}>
                  {t("全部审批")}
                </button>
                <button type="button" className="personal-slip-link" onClick={() => onOpenSession(work.sessionId)}>
                  {t("查看过程")}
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
      <section className="personal-turn-group personal-turn-group--agent" aria-label={t("待回答 · {{title}}", { title: work.title })}>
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
    <section className="personal-turn-group personal-turn-group--agent" aria-label={t("待处理 · {{title}}", { title: work.title })}>
      <div className="personal-bubble-row">
        <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
          <p>
            {t("「{{personalWorkTitle}}」当前状态为「{{personalWorkStatusLabel}}」，可以在完整过程里查看详情。", { personalWorkTitle: personalWorkTitle(work), personalWorkStatusLabel: personalWorkStatusLabel(work) })}
          </p>
          <PersonalBubbleSlips
            options={[
              {
                id: "inspect",
                title: t("查看过程"),
                description: t("打开对应会话查看完整执行记录"),
                onClick: () => onOpenSession(work.sessionId),
              },
            ]}
          />
        </div>
      </div>
    </section>
  );
}
