import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { Project, Session, SessionGitStatus } from "../contracts.js";
import {
  sessionActivityAt,
  sessionTooltipStatusPresentation,
  type SessionTooltipStatusTone,
} from "../session-state.js";
import { pathBasename } from "../platform.js";
import { ChatHistoryIcon } from "./InputPicker.js";
import { t } from "../../../shared/i18n/index.js";

export type SessionTooltipGitLoadState = "idle" | "loading" | "error";

export interface SessionTooltipData {
  kind: "session";
  session: Session;
  projectDisplayName?: string | undefined;
  projectless?: boolean | undefined;
  gitAvailable?: boolean | undefined;
  gitStatus?: SessionGitStatus | undefined;
  gitLoadState?: SessionTooltipGitLoadState | undefined;
  statusLabel?: string | undefined;
  statusTone?: SessionTooltipStatusTone | undefined;
  statusLive?: boolean | undefined;
  rect: DOMRect;
}

export interface ProjectTooltipRoot {
  id?: string | undefined;
  path: string;
  name?: string | undefined;
  isPrimary?: boolean | undefined;
  shared?: boolean | undefined;
}

export interface ProjectTooltipData {
  kind: "project";
  projectName: string;
  workspaceRoot: string;
  roots?: ProjectTooltipRoot[] | undefined;
  sessionCount?: number | undefined;
  isPinned?: boolean | undefined;
  projectless?: boolean | undefined;
  rect: DOMRect;
}

export type SidebarTooltipState = SessionTooltipData | ProjectTooltipData;

export type SidebarTooltipTarget =
  | Omit<SessionTooltipData, "rect">
  | Omit<ProjectTooltipData, "rect">;

/**
 * Format an absolute path for compact display, contracting user home directory to '~'.
 */
export function formatDisplayPath(path: string): string {
  if (!path) return "";
  return path.replace(/^(\/Users\/[^\/]+|\/home\/[^\/]+)/, "~");
}

export function buildProjectTooltipRoots(project: {
  projectless?: boolean | undefined;
  workspaceRoot: string;
  project?: Partial<Project> | undefined;
}): ProjectTooltipRoot[] | undefined {
  if (project.projectless) return undefined;
  const rawRoots = project.project?.roots;
  if (rawRoots && rawRoots.length > 0) {
    const primaryId = project.project?.primaryRootId;
    const items: ProjectTooltipRoot[] = rawRoots.map((root, index) => {
      const isPrimary = primaryId
        ? root.id === primaryId
        : root.path === project.workspaceRoot || index === 0;
      const name = pathBasename(root.path) || root.path;
      return {
        id: root.id,
        path: root.path,
        name,
        isPrimary,
        shared: Boolean(root.shared),
      };
    });
    return items.sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0));
  }
  if (project.workspaceRoot) {
    const name = pathBasename(project.workspaceRoot) || project.workspaceRoot;
    return [
      {
        id: project.project?.primaryRootId ?? "primary",
        path: project.workspaceRoot,
        name,
        isPrimary: true,
      },
    ];
  }
  return undefined;
}

/**
 * Format a timestamp into an intuitive relative string and a precise exact date-time string.
 */
export function formatSessionTime(timestamp: number): { friendly: string; exact: string } {
  if (!timestamp || isNaN(timestamp) || timestamp <= 0) {
    return { friendly: t("刚刚"), exact: "" };
  }

  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);

  const pad = (n: number) => n.toString().padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());

  const exact = `${year}-${month}-${day} ${hours}:${minutes}`;

  // Within 1 minute
  if (diffMs < 60 * 1000 && diffMs >= -30 * 1000) {
    return { friendly: t("刚刚"), exact };
  }

  // Within 1 hour
  if (diffMin < 60 && diffMin > 0) {
    return { friendly: t("{{diffMin}} 分钟前", { diffMin }), exact };
  }

  // Same calendar day
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (isToday) {
    return { friendly: t("今天 {{hours}}:{{minutes}}", { hours, minutes }), exact };
  }

  // Yesterday
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) {
    return { friendly: t("昨天 {{hours}}:{{minutes}}", { hours, minutes }), exact };
  }

  // Same year
  if (date.getFullYear() === now.getFullYear()) {
    return { friendly: t("{{month}}月{{date}}日 {{hours}}:{{minutes}}", { month: date.getMonth() + 1, date: date.getDate(), hours, minutes }), exact };
  }

  // Older years
  return { friendly: t("{{year}}年{{month}}月{{date}}日", { year, month: date.getMonth() + 1, date: date.getDate() }), exact };
}

function FolderIconSvg() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" fillOpacity="0.85" aria-hidden="true">
      <path d="M1.75 2.5A1.75 1.75 0 0 0 0 4.25v7.5C0 12.72.78 13.5 1.75 13.5h12.5A1.75 1.75 0 0 0 16 11.75v-6A1.75 1.75 0 0 0 14.25 4H7.88L6.44 2.56A1.75 1.75 0 0 0 5.2 2.05H1.75Z" />
    </svg>
  );
}

function PinIconSvg() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 2 5 0-1 4 2 3H4l2-3V2ZM8 9v5" />
    </svg>
  );
}

function SessionIconSvg({ width = 14, height = 14 }: { width?: number; height?: number }) {
  return <ChatHistoryIcon width={width} height={height} />;
}

function BranchIconSvg() {
  return (
    <svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="3.5" cy="3.5" r="1.5" />
      <circle cx="3.5" cy="10.5" r="1.5" />
      <circle cx="10.5" cy="5.5" r="1.5" />
      <path d="M3.5 5v4M10.5 7v-.5a3 3 0 0 0-3-3h-4" />
    </svg>
  );
}

function GitLoadingSpinnerSvg() {
  return (
    <svg
      className="sidebar-hover-card__git-spinner"
      viewBox="0 0 16 16"
      width="11"
      height="11"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.8" />
      <path
        d="M8 2.5C11.0376 2.5 13.5 4.96243 13.5 8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function renderSessionGitSection(state: SessionTooltipData): ReactNode {
  const { session, gitAvailable, gitStatus, gitLoadState } = state;
  const worktree = session.worktree;
  const hasGitContext = Boolean(gitAvailable || worktree || gitStatus);
  if (!hasGitContext || session.remoteConnection) return null;

  const isWorktree = Boolean(worktree || session.executionMode === "worktree" || gitStatus?.worktreeId);
  const modeLabel = isWorktree ? t("工作树") : t("本地");
  const worktreeUnavailable = Boolean(worktree && worktree.state !== "active");
  const branchLabel = gitStatus
    ? (gitStatus.branch ?? "Detached HEAD")
    : worktree
      ? (worktree.branch ?? "Detached HEAD")
      : undefined;

  if (worktreeUnavailable) {
    const unavailableLabel = worktree?.state === "invalid" ? t("工作树不可用") : t("工作树已移除");
    return (
      <div className="sidebar-hover-card__git">
        <div className="sidebar-hover-card__git-top">
          <span className="sidebar-hover-card__git-branch-wrap" title={branchLabel ?? "Detached HEAD"}>
            <BranchIconSvg />
            <span className="sidebar-hover-card__git-branch-name">{branchLabel ?? "Detached HEAD"}</span>
            <span className="sidebar-hover-card__git-mode sidebar-hover-card__git-mode--warn">{modeLabel}</span>
          </span>
          <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--conflict">
            {unavailableLabel}
          </span>
        </div>
      </div>
    );
  }

  if (gitStatus) {
    const countItems: Array<{ key: string; className: string; text: string }> = [];
    if (gitStatus.conflictCount > 0) {
      countItems.push({ key: "conflict", className: "sidebar-hover-card__git-count--conflict", text: t("冲突 {{count}}", { count: gitStatus.conflictCount }) });
    }
    if (gitStatus.stagedCount > 0) {
      countItems.push({ key: "staged", className: "sidebar-hover-card__git-count--staged", text: t("暂存 {{count}}", { count: gitStatus.stagedCount }) });
    }
    if (gitStatus.unstagedCount > 0) {
      countItems.push({ key: "unstaged", className: "sidebar-hover-card__git-count--unstaged", text: t("修改 {{count}}", { count: gitStatus.unstagedCount }) });
    }
    if (gitStatus.untrackedCount > 0) {
      countItems.push({ key: "untracked", className: "sidebar-hover-card__git-count--untracked", text: t("未跟踪 {{count}}", { count: gitStatus.untrackedCount }) });
    }
    const shortHead = gitStatus.head ? gitStatus.head.slice(0, 7) : undefined;
    const hasDetailRow = countItems.length > 0 || Boolean(shortHead);

    return (
      <div className="sidebar-hover-card__git">
        <div className="sidebar-hover-card__git-top">
          <span className="sidebar-hover-card__git-branch-wrap" title={branchLabel}>
            <BranchIconSvg />
            <span className="sidebar-hover-card__git-branch-name">{branchLabel}</span>
            <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
          </span>
          {gitStatus.conflictCount > 0 ? (
            <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--conflict">{t("存在冲突")}</span>
          ) : gitStatus.dirty ? (
            <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--dirty">
              <span className="sidebar-hover-card__git-dirty-dot" aria-hidden="true" />
              <span>{t("未提交改动")}</span>
            </span>
          ) : (
            <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--clean">{t("工作区干净")}</span>
          )}
        </div>
        {hasDetailRow && (
          <div className="sidebar-hover-card__git-detail">
            {countItems.length > 0 ? (
              <span className="sidebar-hover-card__git-counts">
                {countItems.map((item, index) => (
                  <span key={item.key} className="sidebar-hover-card__git-count-item">
                    {index > 0 && <span className="sidebar-hover-card__git-sep" aria-hidden="true">·</span>}
                    <span className={item.className}>{item.text}</span>
                  </span>
                ))}
              </span>
            ) : (
              <span className="sidebar-hover-card__git-commit-label">{t("当前提交")}</span>
            )}
            {shortHead && <span className="sidebar-hover-card__git-sha">{shortHead}</span>}
          </div>
        )}
      </div>
    );
  }

  if (gitLoadState === "loading") {
    return (
      <div className="sidebar-hover-card__git" aria-busy="true">
        <div className="sidebar-hover-card__git-top">
          {branchLabel ? (
            <span className="sidebar-hover-card__git-branch-wrap" title={branchLabel}>
              <BranchIconSvg />
              <span className="sidebar-hover-card__git-branch-name">{branchLabel}</span>
              <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
            </span>
          ) : (
            <span className="sidebar-hover-card__git-branch-wrap sidebar-hover-card__git-branch-wrap--muted">
              <BranchIconSvg />
              <span>{t("Git 状态")}</span>
              <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
            </span>
          )}
          <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--loading" role="status">
            <GitLoadingSpinnerSvg />
            <span>{t("读取中…")}</span>
          </span>
        </div>
      </div>
    );
  }

  if (gitLoadState === "error") {
    return (
      <div className="sidebar-hover-card__git">
        <div className="sidebar-hover-card__git-top">
          {branchLabel ? (
            <span className="sidebar-hover-card__git-branch-wrap" title={branchLabel}>
              <BranchIconSvg />
              <span className="sidebar-hover-card__git-branch-name">{branchLabel}</span>
              <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
            </span>
          ) : (
            <span className="sidebar-hover-card__git-branch-wrap sidebar-hover-card__git-branch-wrap--muted">
              <BranchIconSvg />
              <span>{t("Git 状态")}</span>
              <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
            </span>
          )}
          <span className="sidebar-hover-card__git-state sidebar-hover-card__git-state--error">{t("暂不可读取")}</span>
        </div>
      </div>
    );
  }

  if (branchLabel) {
    return (
      <div className="sidebar-hover-card__git">
        <div className="sidebar-hover-card__git-top">
          <span className="sidebar-hover-card__git-branch-wrap" title={branchLabel}>
            <BranchIconSvg />
            <span className="sidebar-hover-card__git-branch-name">{branchLabel}</span>
            <span className="sidebar-hover-card__git-mode">{modeLabel}</span>
          </span>
        </div>
      </div>
    );
  }

  return null;
}

export interface SidebarTooltipProps {
  state: SidebarTooltipState | null;
  sourceSession?: Session | undefined;
  onOpenSourceSession?: (session: Session) => void;
  onOpenAutomation?: ((id: string) => void) | undefined;
  disabled?: boolean;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export function SidebarTooltip({ state, sourceSession, onOpenSourceSession, onOpenAutomation, disabled = false, onMouseEnter, onMouseLeave }: SidebarTooltipProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{
    left: number;
    top: number;
    arrowY: number;
    placement: "right" | "left";
  } | null>(null);

  useLayoutEffect(() => {
    if (!state || !cardRef.current) {
      setCoords(null);
      return;
    }

    const card = cardRef.current;
    const cardRect = card.getBoundingClientRect();
    const targetRect = state.rect;
    const cardHeight = cardRect.height || 120;
    const cardWidth = cardRect.width || 260;

    const MARGIN = 10;
    const padding = 12;

    // Place horizontally to the right of trigger by default
    let left = targetRect.right + MARGIN;
    let placement: "right" | "left" = "right";
    if (left + cardWidth > window.innerWidth - padding) {
      left = Math.max(padding, targetRect.left - cardWidth - MARGIN);
      placement = "left";
    }

    // Align vertically with center of trigger
    const triggerCenterY = targetRect.top + targetRect.height / 2;
    let top = triggerCenterY - cardHeight / 2;

    // Viewport clamping
    if (top < padding) {
      top = padding;
    } else if (top + cardHeight > window.innerHeight - padding) {
      top = window.innerHeight - padding - cardHeight;
    }

    const arrowY = Math.max(14, Math.min(cardHeight - 14, triggerCenterY - top));

    setCoords((previous) => (
      previous
      && previous.left === left
      && previous.top === top
      && previous.arrowY === arrowY
      && previous.placement === placement
        ? previous
        : { left, top, arrowY, placement }
    ));
  }, [state]);

  if (typeof document === "undefined" || !state) {
    return null;
  }

  const tooltipStyle: CSSProperties = coords
    ? ({
        "--tooltip-x": `${Math.round(coords.left)}px`,
        "--tooltip-y": `${Math.round(coords.top)}px`,
        "--arrow-y": `${Math.round(coords.arrowY)}px`,
      } as CSSProperties)
    : { visibility: "hidden", position: "fixed", top: -9999, left: -9999 };

  const content = (
    <div
      ref={cardRef}
      className={`sidebar-hover-card sidebar-hover-card--${state.kind}`}
      role="tooltip"
      id="sidebar-hover-tooltip"
      data-placement={coords?.placement ?? "right"}
      style={tooltipStyle}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocusCapture={onMouseEnter}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onMouseLeave?.();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="sidebar-hover-card__arrow" aria-hidden="true" />

      {state.kind === "project" ? (
        <>
          <div className="sidebar-hover-card__header sidebar-hover-card__header--project">
            <span className="sidebar-hover-card__title" title={state.projectName}>
              {state.projectName}
            </span>
            {state.projectless ? (
              <span className="sidebar-hover-card__badge">{t("最近会话")}</span>
            ) : (
              <div className="sidebar-hover-card__meta-group">
                {typeof state.sessionCount === "number" && (
                  <span className="sidebar-hover-card__session-count" title={t("{{count}} 次对话", { count: state.sessionCount })}>
                    <SessionIconSvg width={11} height={11} />
                    <span>{t("{{count}} 次对话", { count: state.sessionCount })}</span>
                  </span>
                )}
                {state.isPinned && (
                  <span className="sidebar-hover-card__pin-badge" title={t("已置顶")} aria-label={t("已置顶")}>
                    <PinIconSvg />
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="sidebar-hover-card__body sidebar-hover-card__body--project">
            {state.projectless && !state.workspaceRoot ? (
              <div className="sidebar-hover-card__section">
                <span className="sidebar-hover-card__label">{t("工作区说明")}</span>
                <div className="sidebar-hover-card__path-box">
                  <span className="sidebar-hover-card__path-empty">{t("未关联独立项目目录（临时工作区）")}</span>
                </div>
              </div>
            ) : (
              <div className="sidebar-hover-card__roots-list" role="list" aria-label={t("项目目录列表")}>
                {(() => {
                  const roots = state.roots && state.roots.length > 0
                    ? state.roots
                    : [{ id: "primary", path: state.workspaceRoot, isPrimary: true }];
                  return roots.map((root) => {
                    const isPrimary = Boolean(root.isPrimary && !root.shared);
                    const displayPath = formatDisplayPath(root.path);
                    return (
                      <div
                        key={root.id || root.path}
                        className="sidebar-hover-card__root-row"
                        role="listitem"
                        title={root.path}
                      >
                        <span
                          className={`sidebar-hover-card__root-icon ${isPrimary ? "sidebar-hover-card__root-icon--primary" : "sidebar-hover-card__root-icon--muted"}`}
                          aria-hidden="true"
                        >
                          <FolderIconSvg />
                        </span>
                        <span className="sidebar-hover-card__root-path" title={root.path}>
                          {displayPath}
                        </span>
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="sidebar-hover-card__header">
            <span className="sidebar-hover-card__icon sidebar-hover-card__icon--session" aria-hidden="true">
              <SessionIconSvg />
            </span>
            <span className="sidebar-hover-card__title" title={state.session.title ?? t("新任务")}>
              {state.session.title?.trim() || t("新任务")}
            </span>
          </div>
          <div className="sidebar-hover-card__body">
            {state.session.automationOrigin && (
              <div className="sidebar-hover-card__row">
                <span className="sidebar-hover-card__label">{t("会话来源")}</span>
                <button type="button" className="sidebar-hover-card__value sidebar-hover-card__source-link"
                  aria-label={t("打开来源定时任务")} data-source-automation-id={state.session.automationOrigin.automationId}
                  disabled={disabled || !onOpenAutomation}
                  onClick={() => onOpenAutomation?.(state.session.automationOrigin!.automationId)}>
                  {t("定时任务")}
                </button>
              </div>
            )}
            {state.session.forkedFrom && (
              <div className="sidebar-hover-card__row">
                <span className="sidebar-hover-card__label">{t("来源会话")}</span>
                {sourceSession ? (
                  <button
                    type="button"
                    className="sidebar-hover-card__value sidebar-hover-card__source-link"
                    data-source-session-id={sourceSession.id}
                    title={sourceSession.title?.trim() || t("新任务")}
                    aria-label={t("打开来源会话：{{title}}", { title: sourceSession.title?.trim() || t("新任务") })}
                    disabled={disabled || !onOpenSourceSession}
                    onClick={() => onOpenSourceSession?.(sourceSession)}
                  >
                    {sourceSession.title?.trim() || t("新任务")}
                  </button>
                ) : (
                  <span className="sidebar-hover-card__value">{t("来源会话不可用")}</span>
                )}
              </div>
            )}
            {!state.projectless && state.session.projectless !== true && state.projectDisplayName && (
              <div className="sidebar-hover-card__row">
                <span className="sidebar-hover-card__label">{t("所属项目")}</span>
                <span className="sidebar-hover-card__value sidebar-hover-card__value--project">
                  {state.projectDisplayName}
                </span>
              </div>
            )}

            {(() => {
              const resolvedStatus = state.statusLabel
                ? {
                    label: state.statusLabel,
                    tone: state.statusTone ?? "progress",
                    live: state.statusLive ?? false,
                  }
                : sessionTooltipStatusPresentation(
                    state.session.taskStatus,
                    true,
                    state.session.activeRunStatus,
                  );
              return (
                <div className="sidebar-hover-card__row">
                  <span className="sidebar-hover-card__label">{t("任务状态")}</span>
                  <span className={`sidebar-hover-card__status sidebar-hover-card__status--${resolvedStatus.tone}`}>
                    <span
                      className={`sidebar-hover-card__status-dot${resolvedStatus.live ? " sidebar-hover-card__status-dot--live" : ""}`}
                    />
                    <span>{resolvedStatus.label}</span>
                  </span>
                </div>
              );
            })()}

            <div className="sidebar-hover-card__row">
              <span className="sidebar-hover-card__label">{t("最近会话")}</span>
              <div className="sidebar-hover-card__time-wrapper">
                {(() => {
                  const time = formatSessionTime(sessionActivityAt(state.session));
                  return (
                    <>
                      {time.exact ? (
                        <>
                          <span className="sidebar-hover-card__time-exact">({time.exact})</span>
                          <span className="sidebar-hover-card__time-friendly">{time.friendly}</span>
                        </>
                      ) : (
                        <span className="sidebar-hover-card__time-friendly">
                          {time.friendly}
                        </span>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>

            {renderSessionGitSection(state)}
          </div>
        </>
      )}
    </div>
  );

  return createPortal(content, document.body);
}
