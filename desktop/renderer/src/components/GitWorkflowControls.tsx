import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type {
  GitDiffScope,
  GitFetchResult,
  GitMergeResult,
  GitPullResult,
  GitPushResult,
  GitRemoteStatus,
  ProjectGitContext,
  SessionGitCommitResult,
  SessionGitDiff,
  SessionGitMutationResult,
  SessionGitStatus,
  SessionGitSuggestCommitMessageResult,
} from "../contracts.js";
import { GitCommitJobsContext, useGitCommitJobs } from "../app/useGitCommitJobs.js";
import { runtimeBusinessCode, userFacingError } from "../session-state.js";
import { Button, Spinner } from "./Button.js";
import { Toggle } from "./Toggle.js";
import { useDialogFocusLifecycle } from "./useDialogFocusLifecycle.js";
import { DropdownMenu } from "./DropdownMenu.js";
import { ToastContainer, type ToastItem } from "./ToastContainer.js";
import { Select } from "./Select.js";
import { GitBranchIcon, PlusIcon } from "./MenuIcons.js";
import { t } from "../../../shared/i18n/index.js";


interface GitWorkflowControlsProps {
  sessionId: string;
  workspaceRoot: string;
  status: SessionGitStatus;
  disabled: boolean;
  workspaceMutationDisabled?: boolean;
  onRefresh(): void;
  openRequest?: number | undefined;
  onClose?: (() => void) | undefined;
  compact?: boolean | undefined;
  expanded?: boolean | undefined;
  dialogOnly?: boolean | undefined;
  diffSummary?: SessionGitDiff | undefined;
  readDiff?: ((sessionId: string, scope: GitDiffScope) => Promise<SessionGitDiff>) | undefined;
  onCreateBranch?: (() => void) | undefined;
  /** The composer's current model, used to draft a commit message left blank. */
  modelId?: string | undefined;
  switchBranch?: (
    sessionId: string, branch: string, operationId: string,
  ) => Promise<SessionGitMutationResult>;
  readRemoteStatus?: (sessionId: string) => Promise<GitRemoteStatus>;
  readProjectGitContext?: (workspaceRoot: string) => Promise<ProjectGitContext>;
  commit?: (
    sessionId: string, message: string, operationId: string,
  ) => Promise<SessionGitCommitResult>;
  suggestCommitMessage?: (
    sessionId: string, includeUnstaged?: boolean, modelId?: string,
  ) => Promise<SessionGitSuggestCommitMessageResult>;
  stage?: (sessionId: string, paths: string[], operationId: string) => Promise<unknown>;
  fetch?: (sessionId: string, operationId: string) => Promise<GitFetchResult>;
  pull?: (sessionId: string, operationId: string) => Promise<GitPullResult>;
  push?: (sessionId: string, operationId: string) => Promise<GitPushResult>;
  merge?: (
    sessionId: string, target: string, operationId: string,
  ) => Promise<GitMergeResult>;
  mergeAbort?: (sessionId: string, operationId: string) => Promise<GitMergeResult>;
  rebase?: (
    sessionId: string, target: string, operationId: string,
  ) => Promise<GitMergeResult>;
  rebaseContinue?: (sessionId: string, operationId: string) => Promise<GitMergeResult>;
  rebaseAbort?: (sessionId: string, operationId: string) => Promise<GitMergeResult>;
}

const defaults = {
  readRemoteStatus: (sessionId: string) => window.eidosRuntime.readSessionGitRemoteStatus(sessionId),
  readProjectGitContext: (workspaceRoot: string) => (
    window.eidosRuntime.readProjectGitContext(workspaceRoot)
  ),
  commit: (sessionId: string, message: string, operationId: string) => (
    window.eidosRuntime.commitSessionGit(sessionId, message, operationId)
  ),
  suggestCommitMessage: (sessionId: string, includeUnstaged = true, modelId?: string) => (
    window.eidosRuntime.suggestSessionGitCommitMessage(sessionId, includeUnstaged, modelId)
  ),
  stage: (sessionId: string, paths: string[], operationId: string) => (
    window.eidosRuntime.stageSessionGit(sessionId, paths, operationId)
  ),
  switchBranch: (sessionId: string, branch: string, operationId: string) => (
    window.eidosRuntime.switchSessionGitBranch(sessionId, branch, operationId)
  ),
  fetch: (sessionId: string, operationId: string) => (
    window.eidosRuntime.fetchSessionGit(sessionId, operationId)
  ),
  pull: (sessionId: string, operationId: string) => (
    window.eidosRuntime.pullSessionGit(sessionId, operationId)
  ),
  push: (sessionId: string, operationId: string) => (
    window.eidosRuntime.pushSessionGit(sessionId, operationId)
  ),
  merge: (sessionId: string, target: string, operationId: string) => (
    window.eidosRuntime.mergeSessionGit(sessionId, target, operationId)
  ),
  mergeAbort: (sessionId: string, operationId: string) => (
    window.eidosRuntime.abortSessionGitMerge(sessionId, operationId)
  ),
  rebase: (sessionId: string, target: string, operationId: string) => (
    window.eidosRuntime.rebaseSessionGit(sessionId, target, operationId)
  ),
  rebaseContinue: (sessionId: string, operationId: string) => (
    window.eidosRuntime.continueSessionGitRebase(sessionId, operationId)
  ),
  rebaseAbort: (sessionId: string, operationId: string) => (
    window.eidosRuntime.abortSessionGitRebase(sessionId, operationId)
  ),
};

export function GitWorkflowControls({
  sessionId,
  workspaceRoot,
  status,
  disabled,
  workspaceMutationDisabled = false,
  onRefresh,
  openRequest,
  onClose,
  compact = false,
  expanded = false,
  dialogOnly = false,
  diffSummary,
  readDiff,
  onCreateBranch,
  modelId,
  switchBranch = defaults.switchBranch,
  readRemoteStatus = defaults.readRemoteStatus,
  readProjectGitContext = defaults.readProjectGitContext,
  commit = defaults.commit,
  suggestCommitMessage = defaults.suggestCommitMessage,
  stage = defaults.stage,
  fetch = defaults.fetch,
  pull = defaults.pull,
  push = defaults.push,
  merge = defaults.merge,
  mergeAbort = defaults.mergeAbort,
  rebase = defaults.rebase,
  rebaseContinue = defaults.rebaseContinue,
  rebaseAbort = defaults.rebaseAbort,
}: GitWorkflowControlsProps) {
  const [remote, setRemote] = useState<GitRemoteStatus>();
  const [branches, setBranches] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [message, setMessage] = useState("");
  const [includeUnstaged, setIncludeUnstaged] = useState(true);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<ToastItem>();
  const [operation, setOperation] = useState<GitMergeResult>();
  const [observedDiff, setObservedDiff] = useState<SessionGitDiff>();
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const operationIdsRef = useRef(new Map<string, string>());
  const dialogRef = useRef<HTMLDivElement>(null);
  // The dialog grows from the button that opened it; without one it stays centered.
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ top: number; right: number }>();
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const handledOpenRequestRef = useRef<number | undefined>(undefined);
  const isBusy = busy !== undefined;
  // AppShell owns commit jobs so they outlive this dialog; a standalone
  // instance (tests, isolated previews) falls back to its own controller.
  const sharedJobs = useContext(GitCommitJobsContext);
  const localJobs = useGitCommitJobs(useCallback((text: string, type: ToastItem["type"]) => {
    setNotice({ id: `git-workflow-${type}-${Date.now()}`, message: text, type });
  }, []));
  const jobs = sharedJobs ?? localJobs;
  const job = jobs.active(sessionId);
  const jobRunning = job !== undefined;
  const jobFailure = jobs.failure(sessionId);

  const closeWorkflow = useCallback(() => {
    setMoreOpen(false);
    setWorkflowOpen(false);
    onClose?.();
  }, [onClose]);

  useEffect(() => {
    if (openRequest !== undefined && openRequest > 0) {
      if (handledOpenRequestRef.current === openRequest) return;
      handledOpenRequestRef.current = openRequest;
      setWorkflowOpen(true);
    } else if (openRequest === 0) {
      handledOpenRequestRef.current = 0;
      setWorkflowOpen(false);
    }
  }, [openRequest]);

  useDialogFocusLifecycle({ open: workflowOpen, initialFocusRef: messageRef });

  useLayoutEffect(() => {
    if (!workflowOpen || !anchorRef.current?.isConnected) {
      setAnchor(undefined);
      return;
    }
    const place = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) {
        setAnchor(undefined);
        return;
      }
      setAnchor({ top: Math.round(rect.bottom + 8), right: Math.max(8, Math.round(window.innerWidth - rect.right)) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [workflowOpen]);

  useEffect(() => {
    if (!workflowOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) {
        event.preventDefault();
        closeWorkflow();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeWorkflow, isBusy, workflowOpen]);

  useEffect(() => {
    if (!workflowOpen) return;
    const handleFocusTrap = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ).filter((element) => element.parentElement?.tagName !== "SELECT" && !element.closest("[inert]"));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleFocusTrap);
    return () => window.removeEventListener("keydown", handleFocusTrap);
  }, [workflowOpen]);

  const targets = useMemo(
    () => branches.filter((branch) => branch !== status.branch),
    [branches, status.branch],
  );

  const loadObservations = useCallback(async (): Promise<void> => {
    try {
      const [nextRemote, context] = await Promise.all([
        readRemoteStatus(sessionId),
        readProjectGitContext(workspaceRoot),
      ]);
      setRemote(nextRemote);
      setBranches(context.branches);
      setTarget((current) => (
        current && context.branches.includes(current) && current !== status.branch
          ? current
          : context.branches.find((branch) => branch !== status.branch) ?? ""
      ));
    } catch (cause: unknown) {
      setError(userFacingError(cause));
    }
  }, [readProjectGitContext, readRemoteStatus, sessionId, status.branch, workspaceRoot]);

  useEffect(() => {
    setRemote(undefined);
    setBranches([]);
    setOperation(undefined);
    setObservedDiff(undefined);
    setMoreOpen(false);
    setError(undefined);
    void loadObservations();
  }, [loadObservations]);

  // A failed job hands its draft back the next time the dialog opens.
  useEffect(() => {
    if (!workflowOpen || !jobFailure) return;
    const draft = jobFailure.message;
    if (draft !== undefined) setMessage((current) => (current.trim() ? current : draft));
    setIncludeUnstaged(jobFailure.includeUnstaged);
    jobs.clearFailure(sessionId);
  }, [jobFailure, jobs, sessionId, workflowOpen]);

  const jobWasRunningRef = useRef(false);
  useEffect(() => {
    if (jobWasRunningRef.current && !jobRunning) void loadObservations();
    jobWasRunningRef.current = jobRunning;
  }, [jobRunning, loadObservations]);

  useEffect(() => {
    if (!workflowOpen || diffSummary !== undefined) return;
    const reader = readDiff ?? (
      typeof window !== "undefined" && typeof window.eidosRuntime?.readSessionGitDiff === "function"
        ? (id: string, scope: GitDiffScope) => window.eidosRuntime.readSessionGitDiff(id, scope)
        : undefined
    );
    if (!reader) return;
    let active = true;
    void reader(sessionId, "head")
      .then((nextDiff) => {
        if (active) setObservedDiff(nextDiff);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [diffSummary, readDiff, sessionId, workflowOpen]);

  const effectiveDiffStats = useMemo(() => {
    const source = diffSummary ?? observedDiff;
    if (!source) return undefined;
    if (includeUnstaged) {
      return { additions: source.additions, deletions: source.deletions };
    }
    if (status.stagedCount === 0) {
      return { additions: 0, deletions: 0 };
    }
    if (status.unstagedCount === 0 && status.untrackedCount === 0) {
      return { additions: source.additions, deletions: source.deletions };
    }
    const stagedSet = new Set(status.stagedFiles);
    const hasOverlap = status.unstagedFiles.some((path) => stagedSet.has(path));
    if (!hasOverlap && source.fileStats.length > 0) {
      let additions = 0;
      let deletions = 0;
      for (const stat of source.fileStats) {
        if (stagedSet.has(stat.path)) {
          additions += stat.additions;
          deletions += stat.deletions;
        }
      }
      return { additions, deletions };
    }
    return { additions: source.additions, deletions: source.deletions };
  }, [
    diffSummary,
    includeUnstaged,
    observedDiff,
    status.stagedCount,
    status.stagedFiles,
    status.unstagedCount,
    status.unstagedFiles,
    status.untrackedCount,
  ]);

  const run = async <Result,>(
    name: string,
    requestKey: string,
    action: (operationId: string) => Promise<Result>,
    observe?: (result: Result) => void,
  ): Promise<Result | null> => {
    setBusy(name);
    setError(undefined);
    try {
      const operationId = operationIdsRef.current.get(requestKey) ?? crypto.randomUUID();
      operationIdsRef.current.set(requestKey, operationId);
      const result = await action(operationId);
      operationIdsRef.current.delete(requestKey);
      observe?.(result);
      onRefresh();
      await loadObservations();
      return result;
    } catch (cause: unknown) {
      const code = runtimeBusinessCode(cause);
      if (
        code !== undefined
        && code !== "OPERATION_IN_PROGRESS"
        && code !== "INTERNAL_ERROR"
      ) {
        operationIdsRef.current.delete(requestKey);
      }
      setError(userFacingError(cause));
      return null;
    } finally {
      setBusy(undefined);
    }
  };

  const runRemote = <Result extends GitRemoteStatus>(
    name: string,
    requestKey: string,
    action: (operationId: string) => Promise<Result>,
  ): Promise<Result | null> => run(name, requestKey, action, (result) => setRemote(result));

  const runOperation = (
    name: string,
    requestKey: string,
    action: (operationId: string) => Promise<GitMergeResult>,
  ): Promise<GitMergeResult | null> => run(name, requestKey, action, setOperation);

  const controlsDisabled = disabled || isBusy || jobRunning;
  const treeChangesDisabled = controlsDisabled || workspaceMutationDisabled;
  const upstream = remote?.upstream;
  const localSession = status.worktreeId === null;
  const canCreateBranch = onCreateBranch && (localSession || status.branch === null);
  const unstagedPaths = [...status.unstagedFiles, ...status.untrackedFiles];
  const canCommit = status.stagedCount > 0 || (includeUnstaged && unstagedPaths.length > 0);

  const jobApi = { stage, suggestCommitMessage, commit, push };

  const commitChanges = (pushAfterCommit: boolean): void => {
    if (disabled || status.branch === null || !canCommit || isBusy || jobRunning) return;
    const started = jobs.start({
      sessionId,
      kind: pushAfterCommit ? "commit-push" : "commit",
      branch: status.branch,
      head: status.head,
      message,
      includeUnstaged,
      stagePaths: includeUnstaged ? unstagedPaths : [],
      upstream: remote?.upstream ?? null,
      modelId,
      api: jobApi,
      onSettled: onRefresh,
    });
    if (!started) return;
    setMessage("");
    closeWorkflow();
  };

  const pushChanges = (): void => {
    if (disabled || status.branch === null || isBusy || jobRunning) return;
    const started = jobs.start({
      sessionId,
      kind: "push",
      branch: status.branch,
      head: status.head,
      message: "",
      includeUnstaged,
      stagePaths: [],
      upstream: remote?.upstream ?? null,
      api: jobApi,
      onSettled: onRefresh,
    });
    if (started) closeWorkflow();
  };

  const branchMenuItems = [
    ...branches.map((branch) => ({
      key: `branch-${branch}`,
      label: branch,
      icon: <GitBranchIcon />,
      checked: branch === status.branch,
      disabled: treeChangesDisabled || status.dirty || branch === status.branch,
      onClick: () => {
        void run(
          "switch-branch",
          `switch-branch:${branch}:${status.head}`,
          (operationId) => switchBranch(sessionId, branch, operationId),
        );
      },
    })),
    ...(canCreateBranch
      ? [
          {
            key: "create-branch",
            label: localSession ? t("创建分支...") : t("在此创建分支..."),
            icon: <PlusIcon />,
            separator: branches.length > 0,
            disabled: treeChangesDisabled || (localSession && status.dirty),
            onClick: () => onCreateBranch?.(),
          },
        ]
      : []),
  ];

  const dialogNode = workflowOpen && (
    <div
      className={`modal-backdrop git-workflow-modal-backdrop${anchor ? " git-workflow-modal-backdrop--anchored" : ""}`}
      onClick={!isBusy ? closeWorkflow : undefined}
    >
      <div
        ref={dialogRef}
        className={`modal-dialog git-workflow-dialog${anchor ? " git-workflow-dialog--anchored" : ""}`}
        style={anchor ? { top: anchor.top, right: anchor.right, maxHeight: `calc(100vh - ${anchor.top + 12}px)` } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby="git-workflow-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="git-workflow-dialog-header">
          <div className="git-workflow-title-row">
            <h3 id="git-workflow-dialog-title">{t("提交和推送")}</h3>
            <button
              type="button"
              className="git-workflow-dialog-close"
              aria-label={t("关闭提交和推送")}
              disabled={isBusy}
              onClick={closeWorkflow}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <div className="git-workflow-branch-row">
            <svg className="git-workflow-branch-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="4.5" cy="3.5" r="1.5" />
              <circle cx="4.5" cy="12.5" r="1.5" />
              <circle cx="11.5" cy="6" r="1.5" />
              <path d="M4.5 5v6M11.5 7.5c0 2-2 2.5-7 2.5" />
            </svg>
            <span className="git-workflow-branch-name">{status.branch ?? t("分离头指针")}</span>
            {effectiveDiffStats && (effectiveDiffStats.additions > 0 || effectiveDiffStats.deletions > 0) && (
              <span className="git-review-stats git-workflow-diff-stats" aria-label={t("变更行数")}>
                <span className="git-review-stat git-review-stat--addition">+{effectiveDiffStats.additions}</span>
                <span className="git-review-stat git-review-stat--deletion">-{effectiveDiffStats.deletions}</span>
              </span>
            )}
          </div>
        </div>
        <div className="git-workflow-dialog-content">
          <form
            className="git-commit-form"
            onSubmit={(event) => {
              event.preventDefault();
              commitChanges(false);
            }}
          >
            <textarea
              ref={messageRef}
              className="git-commit-textarea"
              aria-label={t("提交信息")}
              rows={3}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter"
                  && !controlsDisabled && status.branch !== null && canCommit) {
                  event.preventDefault();
                  commitChanges(false);
                }
              }}
              placeholder={t("提交信息（留空将自动生成）")}
              maxLength={16_384}
              disabled={controlsDisabled || status.branch === null}
            />
            <div className="git-include-unstaged">
              <label htmlFor="git-include-unstaged-toggle">{t("包含未暂存的更改")}</label>
              <Toggle
                id="git-include-unstaged-toggle"
                checked={includeUnstaged}
                onChange={setIncludeUnstaged}
                disabled={controlsDisabled}
                label={t("包含未暂存的更改")}
              />
            </div>
            <div className="git-commit-actions">
              <Button
                type="submit"
                size="medium"
                variant="secondary"
                loading={job?.kind === "commit"}
                disabled={controlsDisabled || status.branch === null || !canCommit}
              >
                {t("提交")}
              </Button>
              <Button
                type="button"
                size="medium"
                variant="primary"
                loading={job?.kind === "commit-push"}
                disabled={controlsDisabled || status.branch === null || !canCommit}
                onClick={() => commitChanges(true)}
              >
                {t("提交并推送")}
              </Button>
              <Button
                type="button"
                size="medium"
                variant="secondary"
                className="git-workflow-more-btn"
                aria-expanded={moreOpen}
                aria-controls="git-workflow-more-panel"
                disabled={isBusy}
                onClick={() => setMoreOpen((open) => !open)}
              >
                {t("更多")}
                <svg className="git-workflow-more-chevron" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m4 6 4 4 4-4" />
                </svg>
              </Button>
            </div>
          </form>

          <div
            id="git-workflow-more-panel"
            className={`git-workflow-more-panel${moreOpen ? " is-open" : ""}`}
            aria-hidden={!moreOpen || undefined}
            inert={!moreOpen ? true : undefined}
          >
            <div className="git-workflow-more-inner">
              <div className="git-workflow-more-content">
                <div className="git-remote-actions" role="group" aria-label={t("远端同步")}>
                  <Button size="small" className="git-remote-seg-btn" disabled={controlsDisabled} loading={busy === "fetch"}
                    onClick={() => void runRemote(
                      "fetch", `fetch:${remote?.upstream?.remote ?? ""}:${status.head}`,
                      (id) => fetch(sessionId, id),
                    )}>{t("获取")}</Button>
                  <Button size="small" className="git-remote-seg-btn" disabled={treeChangesDisabled || status.branch === null}
                    loading={busy === "pull"}
                    onClick={() => void runRemote(
                      "pull", `pull:${remote?.upstream?.remote ?? ""}:${remote?.upstream?.branch ?? ""}:${status.head}`,
                      (id) => pull(sessionId, id),
                    )}>{t("拉取")}</Button>
                  <Button size="small" className="git-remote-seg-btn" disabled={controlsDisabled || status.branch === null}
                    loading={job?.kind === "push"}
                    onClick={pushChanges}>{t("推送")}</Button>
                </div>

                <div className="git-advanced-controls">
                  <Select
                    aria-label={t("合并或变基目标分支")}
                    value={target}
                    disabled={treeChangesDisabled || status.branch === null || targets.length === 0}
                    onChange={(event) => setTarget(event.target.value)}
                  >
                    {targets.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
                  </Select>
                  <div className="git-advanced-actions">
                    <Button size="small" variant="secondary" disabled={treeChangesDisabled || !target || status.branch === null}
                      loading={busy === "merge"}
                      onClick={() => void runOperation(
                        "merge", `merge:${target}:${status.head}`, (id) => merge(sessionId, target, id),
                      )}>
                      {t("合并")}
                    </Button>
                    <Button size="small" variant="secondary" disabled={treeChangesDisabled || !target || status.branch === null}
                      loading={busy === "rebase"}
                      onClick={() => void runOperation(
                        "rebase", `rebase:${target}:${status.head}`, (id) => rebase(sessionId, target, id),
                      )}>
                      {t("变基")}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {operation?.operationState !== undefined && operation.operationState !== "none" && (
            <aside className="git-operation-conflict" aria-label={t("Git 冲突处理")}>
              <strong>{operation.operationState === "merge" ? t("合并冲突") : t("变基冲突")}</strong>
              <ul>{operation.conflictFiles.map((path) => <li key={path} title={path}>{path}</li>)}</ul>
              {operation.operationState === "merge" ? (
                <div className="git-operation-conflict-actions">
                  <Button size="small" variant="danger" disabled={treeChangesDisabled}
                    onClick={() => void runOperation(
                      "merge-abort", "merge-abort", (id) => mergeAbort(sessionId, id),
                    )}>
                    {t("中止合并")}
                  </Button>
                </div>
              ) : (
                <div className="git-operation-conflict-actions">
                  <Button size="small" variant="secondary" className="git-conflict-abort-btn" disabled={treeChangesDisabled}
                    onClick={() => void runOperation(
                      "rebase-abort", "rebase-abort", (id) => rebaseAbort(sessionId, id),
                    )}>
                    {t("中止变基")}
                  </Button>
                  <Button size="small" variant="primary" disabled={treeChangesDisabled}
                    onClick={() => void runOperation(
                      "rebase-continue", "rebase-continue", (id) => rebaseContinue(sessionId, id),
                    )}>
                    {t("继续变基")}
                  </Button>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );

  // 浮于整个窗口之上：经 Portal 挂到 body，避免被右侧 workspace-drawer
  //（transform/overflow/backdrop-filter 层叠上下文）捕获裁剪。
  const dialogContent = dialogNode && typeof document !== "undefined" && document.body
    ? createPortal(dialogNode, document.body)
    : dialogNode;

  const errorToast: ToastItem | undefined = error
    ? { id: `git-workflow-error-${error}`, message: error, type: "error", duration: 4000 }
    : undefined;
  const toastItems = [errorToast, notice].filter((toast): toast is ToastItem => toast !== undefined);
  const toastNode = toastItems.length > 0 && (
    <ToastContainer
      toasts={toastItems}
      onDismiss={(id) => {
        if (id === errorToast?.id) setError(undefined);
        if (id === notice?.id) setNotice(undefined);
      }}
    />
  );
  const progressTitle = job?.phase === "pushing" ? t("正在推送") : t("正在提交");

  if (dialogOnly) {
    return (
      <div className="git-workflow-controls git-workflow-controls--dialog-only" aria-label="Git workflow">
        {dialogContent}
        {toastNode}
      </div>
    );
  }

  if (compact) {
    return (
      <div className="git-workflow-controls git-workflow-controls--compact" aria-label="Git workflow">
        <div className="git-workflow-pill-group" aria-label={t("提交推送与分支管理")}>
          <button
            ref={anchorRef}
            type="button"
            className={`git-workflow-pill-action${expanded ? " git-workflow-pill-action--expanded" : ""}`}
            aria-label={t("提交或推送")}
            aria-haspopup="dialog"
            aria-expanded={workflowOpen}
            aria-busy={jobRunning || undefined}
            disabled={disabled || isBusy}
            onClick={() => setWorkflowOpen(true)}
            title={jobRunning ? progressTitle : t("提交或推送")}
          >
            {jobRunning
              ? <Spinner size={13} />
              : <span className="git-workflow-commit-glyph" aria-hidden="true" />}
            {expanded && <span className="git-workflow-pill-label">{t("提交或推送")}</span>}
          </button>
          <DropdownMenu
            className="git-workflow-branch-dropdown"
            menuClassName="git-workflow-branch-menu"
            label={t("切换分支")}
            triggerAriaLabel={t("切换分支")}
            trigger={(
              <span
                className="git-workflow-branch-trigger"
                title={t("当前分支: {{branch}}{{value}}{{value2}}", { branch: status.branch ?? t("分离状态"), value: remote?.ahead ? ` ↑${remote.ahead}` : "", value2: remote?.behind ? ` ↓${remote.behind}` : "" })}
              >
                <span className="git-workflow-branch-glyph" aria-hidden="true" />
                <span className="dropdown-caret" aria-hidden="true">▾</span>
              </span>
            )}
            items={branchMenuItems.length > 0
              ? branchMenuItems
              : [{ key: "none", label: status.branch ?? t("无可用分支"), disabled: true, onClick: () => undefined }]}
          />
        </div>
        {dialogContent}
        {toastNode}
      </div>
    );
  }

  return (
    <section className="git-workflow-controls" aria-label="Git workflow">
      <div className="git-workflow-observation">
        {localSession && branches.length > 0 ? (
          <label className="git-local-branch-control">
            <span className="sr-only">{t("当前本地分支")}</span>
            <Select
              aria-label={t("当前本地分支")}
              value={status.branch ?? ""}
              disabled={treeChangesDisabled || status.dirty}
              onChange={(event) => {
                const branch = event.target.value;
                if (branch && branch !== status.branch) {
                  void run(
                    "switch-branch",
                    `switch-branch:${branch}:${status.head}`,
                    (operationId) => switchBranch(sessionId, branch, operationId),
                  );
                }
              }}
            >
              {status.branch === null && <option value="">Detached HEAD</option>}
              {branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
            </Select>
          </label>
        ) : (
          <strong>{status.branch ?? "Detached HEAD"}</strong>
        )}
        {upstream ? <span>{upstream.remote}/{upstream.branch}</span> : <span>No upstream</span>}
        {remote?.ahead !== null && remote?.ahead !== undefined
          && remote.behind !== null && remote.behind !== undefined && (
          <span>↑{remote.ahead} ↓{remote.behind}</span>
        )}
      </div>

      {canCreateBranch && (
        <Button
          size="small"
          variant={localSession ? "secondary" : "primary"}
          disabled={treeChangesDisabled || (localSession && status.dirty)}
          onClick={onCreateBranch}
        >
          {localSession ? t("创建分支") : t("在此创建分支")}
        </Button>
      )}

      <button
        ref={anchorRef}
        type="button"
        className="git-workflow-trigger"
        aria-haspopup="dialog"
        aria-expanded={workflowOpen}
        aria-busy={jobRunning || undefined}
        title={jobRunning ? progressTitle : undefined}
        onClick={() => setWorkflowOpen(true)}
      >
        {jobRunning && <Spinner size={13} />}
        <span>{t("提交或推送")}</span>
      </button>
      {dialogContent}

      {toastNode}
    </section>
  );
}
