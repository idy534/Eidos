import type { MouseEvent } from "react";
import { Button } from "./Button.js";
import { MoreHorizontalIcon } from "./MenuIcons.js";
import { Tooltip } from "./Tooltip.js";
import { WorkspaceFileIcon, WorkspaceFolderIcon } from "./WorkspaceFileIcon.js";
import { t } from "../../../shared/i18n/index.js";

/**
 * Split a repository/workspace path into directory prefix and filename.
 */
export function splitReviewPath(fullPath: string): { dir: string; name: string } {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: fullPath };
  return {
    dir: fullPath.slice(0, idx + 1),
    name: fullPath.slice(idx + 1) || fullPath,
  };
}

function OpenInEditorIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M8 4H5.5A1.5 1.5 0 0 0 4 5.5V14A1.5 1.5 0 0 0 5.5 15.5H14.5A1.5 1.5 0 0 0 16 14V11.5M11.5 4H16V8.5M16 4 10 10" />
    </svg>
  );
}

export interface ReviewFileHeaderProps {
  path: string;
  expanded: boolean;
  controlsId: string;
  onToggle: () => void;
  additions?: number | undefined;
  deletions?: number | undefined;
  statsUnknownLabel?: string | undefined;
  showEditorAction?: boolean | undefined;
  editorDisabled?: boolean | undefined;
  editorTooltip?: string | undefined;
  editorTitle?: string | undefined;
  onOpenInEditor?: (() => void) | undefined;
  showWorkspaceAction?: boolean | undefined;
  workspaceDisabled?: boolean | undefined;
  workspaceTooltip?: string | undefined;
  workspaceTitle?: string | undefined;
  onOpenInWorkspace?: (() => void) | undefined;
  contextMenuActive?: boolean | undefined;
  onContextMenu?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  showMoreAction?: boolean | undefined;
  onMoreAction?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}

/**
 * Shared flat hairline-divided file row header for Text Review and Git Review panels.
 */
export function ReviewFileHeader({
  path,
  expanded,
  controlsId,
  onToggle,
  additions,
  deletions,
  statsUnknownLabel,
  showEditorAction = false,
  editorDisabled = false,
  editorTooltip,
  editorTitle,
  onOpenInEditor,
  showWorkspaceAction = false,
  workspaceDisabled = false,
  workspaceTooltip,
  workspaceTitle,
  onOpenInWorkspace,
  contextMenuActive = false,
  onContextMenu,
  showMoreAction = false,
  onMoreAction,
}: ReviewFileHeaderProps) {
  const { dir, name } = splitReviewPath(path);
  const hasKnownStats = additions !== undefined && deletions !== undefined;
  const hasStats = hasKnownStats || Boolean(statsUnknownLabel);

  return (
    <header
      className={`git-review-file-header${contextMenuActive ? " is-context-active" : ""}`}
      onContextMenu={onContextMenu}
    >
      <button
        type="button"
        className="git-file-button"
        aria-expanded={expanded}
        aria-controls={controlsId}
        aria-label={path}
        onClick={onToggle}
      >
        <span className="git-file-disclosure">
          <svg
            viewBox="0 0 20 20"
            className="git-file-disclosure-icon"
            data-state={expanded ? "open" : "closed"}
            aria-hidden="true"
          >
            <path d="m7 4 5 6-5 6" />
          </svg>
        </span>
        <span className="git-file-icon" aria-hidden="true">
          <WorkspaceFileIcon name={name} size={15} />
        </span>
        <code className="git-file-path">
          {dir ? <span className="git-file-dir">{dir}</span> : null}
          <span className="git-file-name">{name}</span>
        </code>
        {hasStats && (
          <span className="git-file-stats">
            {hasKnownStats ? (
              <>
                <span className="git-file-stat-add">+{additions}</span>
                <span className="git-file-stat-del">-{deletions}</span>
              </>
            ) : (
              <span className="git-file-stat-unknown">{statsUnknownLabel}</span>
            )}
          </span>
        )}
      </button>
      {(showEditorAction || showWorkspaceAction || showMoreAction) && (
        <div className="git-file-open-actions">
          {showEditorAction && onOpenInEditor && (
            <Tooltip content={editorTooltip ?? t("在编辑器中打开 {{path}}", { path })}>
              <Button
                size="small"
                variant="ghost"
                className="git-icon-button"
                icon={<OpenInEditorIcon />}
                aria-label={t("在编辑器中打开 {{path}}", { path })}
                disabled={editorDisabled}
                title={editorTitle ?? t("在编辑器中打开 {{path}}", { path })}
                onClick={onOpenInEditor}
              >
                <span className="sr-only">{t("在编辑器中打开 {{path}}", { path })}</span>
              </Button>
            </Tooltip>
          )}
          {showWorkspaceAction && onOpenInWorkspace && (
            <Tooltip content={workspaceTooltip ?? t("在工作区打开 {{path}}", { path })}>
              <Button
                size="small"
                variant="ghost"
                className="git-icon-button"
                icon={<WorkspaceFolderIcon />}
                aria-label={t("在工作区打开 {{path}}", { path })}
                disabled={workspaceDisabled}
                title={workspaceTitle ?? t("在工作区打开 {{path}}", { path })}
                onClick={onOpenInWorkspace}
              >
                <span className="sr-only">{t("在工作区打开 {{path}}", { path })}</span>
              </Button>
            </Tooltip>
          )}
          {showMoreAction && onMoreAction && (
            <Tooltip content={t("更多操作")} disabled={contextMenuActive}>
              <Button
                size="small"
                variant="ghost"
                className="git-icon-button git-file-more-button"
                icon={<MoreHorizontalIcon />}
                aria-label={t("更多文件操作 {{path}}", { path })}
                aria-haspopup="menu"
                aria-expanded={contextMenuActive}
                onClick={onMoreAction}
              >
                <span className="sr-only">{t("更多文件操作 {{path}}", { path })}</span>
              </Button>
            </Tooltip>
          )}
        </div>
      )}
    </header>
  );
}
