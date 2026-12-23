import { CreateBranchDialog } from "./CreateBranchDialog.js";
import type { EidosRuntimeAPI } from "../../../shared/ipc-api.js";
import type { ProjectRootDto } from "../../../shared/project-workspaces.js";
import { gitFileTarget, gitWorkspaceClient } from "../app/git-workspace-client.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Decoration,
  Diff,
  Hunk,
  getChangeKey,
  parseDiff,
  type ChangeData,
} from "react-diff-view";
import { tokenizeDiffHunks } from "./diff-syntax.js";

import type {
  GitDiffScope,
  SessionGitDiff,
  SessionGitMutationResult,
  SessionGitStatus,
  SessionGitSuggestCommitMessageResult,
  ReviewComment,
  ReviewCommentCreateInput,
} from "../contracts.js";
import { userFacingError } from "../session-state.js";
import { joinWorkspacePath, pathBasename } from "../platform.js";
import { useArtifacts } from "./ArtifactContext.js";
import { Button } from "./Button.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { ContextMenu, DropdownMenu, type DropdownMenuItem } from "./DropdownMenu.js";
import { FieldError } from "./FieldError.js";
import { useInputContext } from "./InputContext.js";
import { ToastContainer } from "./ToastContainer.js";
import { FileDiffIcon, HistoryIcon, TaskScopeIcon, GitBranchIcon, SendIcon } from "./MenuIcons.js";
import { LastTurnChanges, type ItemReviewStats } from "./LastTurnChanges.js";
import { GitWorkflowControls } from "./GitWorkflowControls.js";
import { ReviewFileHeader } from "./ReviewFileHeader.js";
import { buildReviewFileMenuItems } from "./review-file-menu.js";
import { Tooltip } from "./Tooltip.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { t, getLanguage } from "../../../shared/i18n/index.js";

/** Narrowest review panel whose toolbar fits the three scopes side by side with the counts and actions. */
const SEGMENTED_SCOPE_MIN_WIDTH = 420;

const REVIEW_SCOPE_OPTIONS = [
  { value: "uncommitted", get label() { return t("未提交"); } },
  { value: "lastRun", get label() { return t("最近一轮"); } },
  { value: "entireTask", get label() { return t("整个任务"); } },
] as const satisfies readonly { value: ReviewTab; label: string }[];


type ReviewGroup = "staged" | "changes" | "untracked" | "conflicts";

type ReviewTab = "uncommitted" | "lastRun" | "entireTask";

interface FileSelection {
  group: ReviewGroup;
  path: string;
}

interface FileGroup {
  id: ReviewGroup;
  label: string;
  paths: readonly string[];
}

interface ReviewFileState {
  diff?: SessionGitDiff;
  comments: ReviewComment[];
  loading: boolean;
  error?: string;
}

interface GitChangesPanelProps {
  projectId?: string | undefined;
  roots?: ProjectRootDto[] | undefined;
  gitClient?: EidosRuntimeAPI | undefined;
  sessionId: string;
  latestRunId?: string | undefined;
  previousItemId?: string | undefined;
  lastTurnRequest?: {
    runId: string;
    path?: string;
    itemId?: string;
    requestId: number;
  } | undefined;
  items?: import("../contracts.js").Item[] | undefined;
  workspaceRoot: string;
  editorRoots?: ProjectRootDto[] | undefined;
  scope: GitDiffScope;
  status: SessionGitStatus | undefined;
  summary?: SessionGitDiff | undefined;
  loading: boolean;
  error: string | undefined;
  expanded?: boolean | undefined;
  onScopeChange(scope: GitDiffScope): void;
  onRefresh(): void;
  readDiff?: (sessionId: string, scope: GitDiffScope, path?: string) => Promise<SessionGitDiff>;
  openInEditor?: (sessionId: string, path: string) => Promise<void>;
  listComments?: (
    sessionId: string,
    path?: string,
    scope?: GitDiffScope,
  ) => Promise<ReviewComment[]>;
  createComment?: (
    sessionId: string,
    input: ReviewCommentCreateInput,
    operationId: string,
  ) => Promise<ReviewComment>;
  deleteComment?: (
    sessionId: string,
    commentId: string,
    operationId: string,
  ) => Promise<string>;
  suggestCommitMessage?: (
    sessionId: string,
    includeUnstaged?: boolean,
    modelId?: string,
  ) => Promise<SessionGitSuggestCommitMessageResult>;
  stageFiles?: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ) => Promise<SessionGitMutationResult>;
  unstageFiles?: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ) => Promise<SessionGitMutationResult>;
  discardFiles?: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ) => Promise<SessionGitMutationResult>;
  /** The composer's current model, used to draft a commit message left blank. */
  modelId?: string | undefined;
  onSendReviewFeedback?: (feedback: string) => Promise<void>;
  reviewFeedbackDisabled?: boolean;
  workflowDisabled?: boolean;
  workspaceMutationDisabled?: boolean;
  sourceWorkspace?: boolean;
  workspaceRevision?: string | undefined;
  workflowOpenRequest?: number | undefined;
  onWorkflowClose?: (() => void) | undefined;
  onCreateBranch?: (() => void) | undefined;
  repositories?: ProjectRootDto[] | undefined;
  selectedRepositoryId?: string | undefined;
  onSelectRepository?: ((repositoryId: string) => void) | undefined;
}

const defaultReadDiff: NonNullable<GitChangesPanelProps["readDiff"]> = (id, scope, path) => (
  window.eidosRuntime.readSessionGitDiff(id, scope, path)
);
const defaultOpenInEditor: NonNullable<GitChangesPanelProps["openInEditor"]> = (id, path) => (
  window.eidosRuntime.openWorkspacePathInEditor(id, path)
);
const defaultListComments: NonNullable<GitChangesPanelProps["listComments"]> = (
  id, path, scope,
) => window.eidosRuntime.listReviewComments(id, path, scope);
const defaultCreateComment: NonNullable<GitChangesPanelProps["createComment"]> = (
  id, input, operationId,
) => window.eidosRuntime.createReviewComment(id, input, operationId);
const defaultDeleteComment: NonNullable<GitChangesPanelProps["deleteComment"]> = (
  id, commentId, operationId,
) => window.eidosRuntime.deleteReviewComment(id, commentId, operationId);

interface CommentAnchor {
  side: "old" | "new";
  line: number;
}

export function formatReviewFeedback(comments: readonly ReviewComment[]): string {
  const active = comments.filter((comment) => comment.status === "active");
  return [
    t("请处理以下审阅意见："),
    ...active.map((comment) => (
      t("- {{path}}（{{value}}第 {{line}} 行）：{{body}}", { path: comment.path, value: comment.side === "old" ? t("旧") : t("新"), line: comment.line, body: comment.body })
    )),
  ].join("\n");
}

function selectionKey(selection: FileSelection): string {
  return `${selection.group}:${selection.path}`;
}

function diffStats(diff: SessionGitDiff | undefined): { additions: number; deletions: number } {
  return { additions: diff?.additions ?? 0, deletions: diff?.deletions ?? 0 };
}

function ExpandIcon({ collapse }: { collapse: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      {collapse
        ? <path d="M5 3v5m-2-2 2 2 2-2M5 17v-5m-2 2 2-2 2 2M10 5h7M10 10h7M10 15h7" />
        : <path d="M5 8V3m-2 2 2-2 2 2M5 12v5m-2-2 2 2 2-2M10 5h7M10 10h7M10 15h7" />}
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M16.5 8a6.5 6.5 0 0 0-11.1-2L4 7.5M3.5 4.5v3h3M3.5 12a6.5 6.5 0 0 0 11.1 2L16 12.5M16.5 15.5v-3h-3" />
    </svg>
  );
}

function MoreHorizontalIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="5" cy="10" r="1.5" fill="currentColor" />
      <circle cx="10" cy="10" r="1.5" fill="currentColor" />
      <circle cx="15" cy="10" r="1.5" fill="currentColor" />
    </svg>
  );
}

export function GitChangesPanel(props: GitChangesPanelProps) {
  const repositories = useMemo(() => (props.roots ?? []).filter((root, index, roots) => root.repositoryRoot
    && roots.findIndex((entry) => entry.repositoryRoot === root.repositoryRoot) === index), [props.roots]);
  const [selected, setSelected] = useState(repositories[0]?.id ?? "");
  const [refresh, setRefresh] = useState(0);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchBusy, setBranchBusy] = useState(false);
  const [branchError, setBranchError] = useState<string>();
  const [status, setStatus] = useState<SessionGitStatus>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  useEffect(() => { setSelected((value) => repositories.some((root) => root.id === value) ? value : repositories[0]?.id ?? ""); }, [repositories]);
  const root = repositories.find((entry) => entry.id === selected);
  const scoped = Boolean(root);
  const repositoryPath = root?.repositoryRoot === props.roots?.[0]?.repositoryRoot ? props.workspaceRoot : root?.repositoryRoot;
  const editorRoots = useMemo(() => (props.roots ?? []).filter((entry) => entry.repositoryRoot === root?.repositoryRoot), [props.roots, root?.repositoryRoot]);
  const client = useMemo(() => selected && root && repositoryPath ? gitWorkspaceClient(selected, { roots: editorRoots, repositoryPath }, props.projectId) : undefined, [selected, editorRoots, repositoryPath, props.projectId, getLanguage()]);
  useEffect(() => {
    if (!scoped || !client) return;
    let current = true; setLoading(true); setError(undefined); setStatus(undefined);
    void client.readSessionGitStatus(props.sessionId).then((value) => { if (current) setStatus(value); })
      .catch((cause) => { if (current) setError(userFacingError(cause)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [client, scoped, props.sessionId, refresh, root?.path, props.status?.observedAt, props.latestRunId, props.items?.at(-1)?.id, props.workspaceRevision]);
  if (!scoped || !client || !root) return <GitChangesContent {...props} repositories={repositories} selectedRepositoryId={selected} onSelectRepository={setSelected} />;
  const { summary: _summary, ...scopedProps } = props;
  return <div className="git-repository-panel">
    <GitChangesContent {...scopedProps} key={`${props.sessionId}:${selected}`} gitClient={client}
      repositories={repositories} selectedRepositoryId={selected} onSelectRepository={setSelected}
      workspaceRoot={repositoryPath ?? root.path} editorRoots={editorRoots}
      status={status} loading={loading} error={error}
      readDiff={client.readSessionGitDiff} openInEditor={client.openWorkspacePathInEditor} listComments={client.listReviewComments}
      createComment={client.createReviewComment} deleteComment={client.deleteReviewComment}
      onCreateBranch={props.sessionId.startsWith("draft-") ? undefined : props.roots?.[0]?.id === selected ? props.onCreateBranch : () => { setBranchError(undefined); setBranchOpen(true); }}
      onRefresh={() => { setRefresh((value) => value + 1); props.onRefresh(); }} />
    <CreateBranchDialog open={branchOpen} mode="local" busy={branchBusy} error={branchError}
      onCancel={() => { if (!branchBusy) setBranchOpen(false); }}
      onConfirm={(branch) => {
        setBranchBusy(true); setBranchError(undefined);
        void client.createSessionGitBranch(props.sessionId, branch, crypto.randomUUID())
          .then(() => { setBranchOpen(false); setRefresh((value) => value + 1); })
          .catch((cause) => setBranchError(userFacingError(cause)))
          .finally(() => setBranchBusy(false));
      }} />
  </div>;
}

function GitChangesContent(props: GitChangesPanelProps) {
  const gitClient = props.gitClient;
  // 三段语义：
  // - 未提交：Git HEAD vs 工作区，与 session/run 无关；
  // - 最近一轮：最近一次 run 的 Item 补丁；
  // - 整个任务：本 session 全部 run 的 Item 补丁。
  const [reviewTab, setReviewTab] = useState<ReviewTab>("uncommitted");
  // The scope reads as a segmented control whenever the panel has room for it (as in the full-width review);
  // only a cramped dock folds it into a menu.
  const panelRef = useRef<HTMLElement | null>(null);
  const [roomyToolbar, setRoomyToolbar] = useState(false);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const measure = () => setRoomyToolbar(panel.getBoundingClientRect().width >= SEGMENTED_SCOPE_MIN_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);
  const [diffViewType, setDiffViewType] = useState<"unified" | "split">(() => {
    try {
      return localStorage.getItem("eidos.gitDiffViewType") === "split" ? "split" : "unified";
    } catch {
      return "unified";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("eidos.gitDiffViewType", diffViewType);
    } catch {
      // Ignore storage access failures in sandboxed views.
    }
  }, [diffViewType]);
  useEffect(() => {
    setReviewTab(props.lastTurnRequest ? "lastRun" : "uncommitted");
  }, [props.lastTurnRequest?.requestId, props.sessionId]);
  const isItemTab = reviewTab !== "uncommitted";
  const actions = useArtifacts();
  const inputContext = useInputContext();
  const summaryControlled = Object.prototype.hasOwnProperty.call(props, "summary");
  const {
    sessionId,
    workspaceRoot,
    editorRoots,
    scope,
    status,
    summary,
    loading,
    error,
    expanded = false,
    repositories,
    selectedRepositoryId,
    onSelectRepository,
    onScopeChange,
    onRefresh,
    readDiff = defaultReadDiff,
    openInEditor = defaultOpenInEditor,
    listComments = defaultListComments,
    createComment = defaultCreateComment,
    deleteComment = defaultDeleteComment,
    onSendReviewFeedback,
    reviewFeedbackDisabled = false,
    workflowDisabled = false,
    workspaceMutationDisabled = false,
    workflowOpenRequest,
    onWorkflowClose,
    onCreateBranch,
    modelId,
  } = props;
  const runtimeApi: Partial<EidosRuntimeAPI> | undefined =
    typeof window !== "undefined" ? (window.eidosRuntime as Partial<EidosRuntimeAPI> | undefined) : undefined;
  const suggestCommitMessage: GitChangesPanelProps["suggestCommitMessage"] =
    props.suggestCommitMessage
    ?? gitClient?.suggestSessionGitCommitMessage
    ?? runtimeApi?.suggestSessionGitCommitMessage?.bind(runtimeApi);
  const stageFiles: GitChangesPanelProps["stageFiles"] =
    props.stageFiles
    ?? gitClient?.stageSessionGit
    ?? runtimeApi?.stageSessionGit?.bind(runtimeApi);
  const unstageFiles: GitChangesPanelProps["unstageFiles"] =
    props.unstageFiles
    ?? gitClient?.unstageSessionGit
    ?? runtimeApi?.unstageSessionGit?.bind(runtimeApi);
  const discardFiles: GitChangesPanelProps["discardFiles"] =
    props.discardFiles
    ?? gitClient?.discardSessionGit
    ?? runtimeApi?.discardSessionGit?.bind(runtimeApi);
  const isDraft = sessionId.startsWith("draft-");
  const [loadedSummary, setLoadedSummary] = useState<SessionGitDiff>();
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string>();
  const effectiveSummary = summary ?? loadedSummary;

  useEffect(() => {
    let current = true;
    setLoadedSummary(undefined);
    setSummaryError(undefined);
    if (summaryControlled) {
      setSummaryLoading(false);
      return () => { current = false; };
    }
    setSummaryLoading(true);
    void readDiff(sessionId, scope).then((nextSummary) => {
      if (current) setLoadedSummary(nextSummary);
    }).catch((cause: unknown) => {
      if (current) setSummaryError(userFacingError(cause));
    }).finally(() => {
      if (current) setSummaryLoading(false);
    });
    return () => { current = false; };
  }, [readDiff, scope, sessionId, summary, summaryControlled]);

  const groups = useMemo<readonly FileGroup[]>(() => [
    { id: "staged", label: t("已暂存"), paths: status?.stagedFiles ?? [] },
    { id: "changes", label: t("修改"), paths: status?.unstagedFiles ?? [] },
    { id: "untracked", label: t("未跟踪"), paths: status?.untrackedFiles ?? [] },
    { id: "conflicts", label: t("冲突"), paths: status?.conflictFiles ?? [] },
  ], [status, getLanguage()]);
  const visibleGroups = useMemo(
    () => groups.filter((group) => group.paths.length > 0),
    [groups],
  );
  const selections = useMemo(
    () => groups.flatMap((group) => group.paths.map((path) => ({ group: group.id, path }))),
    [groups],
  );
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [fileStates, setFileStates] = useState<Record<string, ReviewFileState>>({});
  const [localError, setLocalError] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState<{ key: string; anchor: CommentAnchor }>();
  const [draftBody, setDraftBody] = useState("");
  const [commentLoading, setCommentLoading] = useState(false);
  const [fileContextMenu, setFileContextMenu] = useState<{
    selection: FileSelection;
    x: number;
    y: number;
    element: HTMLElement;
  }>();
  const [gitActionBusy, setGitActionBusy] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<{
    selection: FileSelection;
    triggerElement: HTMLElement | null;
  }>();
  const [discardError, setDiscardError] = useState<string>();
  const [itemStats, setItemStats] = useState<ItemReviewStats>({
    additions: 0,
    deletions: 0,
    count: 0,
    allExpanded: false,
    statsKnown: true,
  });
  const [itemExpandSignal, setItemExpandSignal] = useState<{ id: number; expand: boolean }>();
  const handleItemStats = useCallback((next: ItemReviewStats) => {
    setItemStats((current) => (
      current.additions === next.additions
      && current.deletions === next.deletions
      && current.count === next.count
      && current.allExpanded === next.allExpanded
      && current.statsKnown === next.statsKnown
        ? current
        : next
    ));
  }, []);
  const requestVersion = useRef(0);
  const loadingKeys = useRef(new Set<string>());
  const loadedKeys = useRef(new Set<string>());

  useEffect(() => {
    requestVersion.current += 1;
    loadingKeys.current.clear();
    loadedKeys.current.clear();
    setExpandedKeys(new Set());
    setFileStates({});
    setLocalError(undefined);
    setDraft(undefined);
    setDraftBody("");
    setFileContextMenu(undefined);
    setPendingDiscard(undefined);
    setDiscardError(undefined);
    // itemStats 由内层 LastTurnChanges 挂载后上报，不在此重置，
    // 否则子先报、父后清会把正确值覆盖回零。
  }, [scope, sessionId, reviewTab]);

  const loadFile = useCallback((selection: FileSelection): Promise<void> => {
    const key = selectionKey(selection);
    if (loadingKeys.current.has(key) || loadedKeys.current.has(key)) return Promise.resolve();
    const version = requestVersion.current;
    loadingKeys.current.add(key);
    setFileStates((current) => ({
      ...current,
      [key]: { comments: current[key]?.comments ?? [], loading: true },
    }));
    return Promise.allSettled([
      readDiff(sessionId, scope, selection.path),
      listComments(sessionId, selection.path, scope),
    ]).then(([diffResult, commentsResult]) => {
      if (requestVersion.current !== version) return;
      if (diffResult.status === "fulfilled") loadedKeys.current.add(key);
      const nextError = diffResult.status === "rejected"
        ? userFacingError(diffResult.reason)
        : commentsResult.status === "rejected"
          ? userFacingError(commentsResult.reason)
          : undefined;
      setFileStates((current) => ({
        ...current,
        [key]: {
          ...(diffResult.status === "fulfilled" ? { diff: diffResult.value } : {}),
          comments: commentsResult.status === "fulfilled" ? commentsResult.value : [],
          loading: false,
          ...(nextError === undefined ? {} : { error: nextError }),
        },
      }));
    }).finally(() => { if (requestVersion.current === version) loadingKeys.current.delete(key); });
  }, [listComments, readDiff, scope, sessionId]);

  const toggleFile = (selection: FileSelection): void => {
    const key = selectionKey(selection);
    const expanding = !expandedKeys.has(key);
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (expanding) void loadFile(selection);
  };

  const operationId = (): string => crypto.randomUUID();

  const invalidateFileCache = (path: string): void => {
    for (const cachedKey of [...loadedKeys.current]) {
      if (cachedKey.endsWith(`:${path}`)) {
        loadedKeys.current.delete(cachedKey);
      }
    }
    setFileStates((current) => {
      let changed = false;
      const next: Record<string, ReviewFileState> = {};
      for (const [entryKey, entryState] of Object.entries(current)) {
        if (entryKey.endsWith(`:${path}`)) {
          changed = true;
          continue;
        }
        next[entryKey] = entryState;
      }
      return changed ? next : current;
    });
  };

  const resolveWorkspaceTarget = (path: string) => (
    editorRoots
      ? gitFileTarget(path, workspaceRoot, editorRoots)
      : { path, ...(selectedRepositoryId ? { rootId: selectedRepositoryId } : {}) }
  );

  const openFileInEditor = (path: string): void => {
    setLocalError(undefined);
    void openInEditor(sessionId, path).catch((cause: unknown) => {
      setLocalError(userFacingError(cause));
    });
  };

  const openFileInWorkspace = (target: ReturnType<typeof resolveWorkspaceTarget>): void => {
    if (!target || !actions?.openFile) return;
    if (target.rootId) {
      actions.openFile(target.path, { rootId: target.rootId });
    } else {
      actions.openFile(target.path);
    }
  };

  const copyClipboard = async (text: string, toastMessage: string): Promise<void> => {
    if (!navigator?.clipboard?.writeText) {
      setLocalError(t("当前环境不支持剪贴板复制。"));
      return;
    }
    setLocalError(undefined);
    try {
      await navigator.clipboard.writeText(text);
      actions?.showToast?.(toastMessage, "info", 2200);
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    }
  };

  const copyFileDiff = async (selection: FileSelection): Promise<void> => {
    setLocalError(undefined);
    try {
      const key = selectionKey(selection);
      let unifiedDiff = fileStates[key]?.diff?.unifiedDiff;
      if (unifiedDiff === undefined) {
        const fetched = await readDiff(sessionId, scope, selection.path);
        unifiedDiff = fetched.unifiedDiff;
      }
      if (!unifiedDiff.trim()) {
        setLocalError(t("该文件没有可复制的文本 Diff"));
        return;
      }
      await copyClipboard(unifiedDiff, t("已复制 Diff"));
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    }
  };

  const runGitFileAction = async (kind: "stage" | "unstage", selection: FileSelection): Promise<void> => {
    if (gitActionBusy) return;
    const handler = kind === "stage" ? stageFiles : unstageFiles;
    if (!handler) return;
    setGitActionBusy(true);
    setLocalError(undefined);
    try {
      await handler(sessionId, [selection.path], operationId());
      invalidateFileCache(selection.path);
      onRefresh();
      const name = pathBasename(selection.path);
      const message = kind === "unstage"
        ? t("已取消暂存 {{name}}", { name })
        : selection.group === "conflicts"
          ? t("已标记为已解决：{{name}}", { name })
          : t("已暂存 {{name}}", { name });
      actions?.showToast?.(message, "info", 2200);
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    } finally {
      setGitActionBusy(false);
    }
  };

  const confirmDiscard = async (): Promise<void> => {
    if (!pendingDiscard || !discardFiles || gitActionBusy) return;
    const targetSelection = pendingDiscard.selection;
    const key = selectionKey(targetSelection);
    setGitActionBusy(true);
    setDiscardError(undefined);
    try {
      await discardFiles(sessionId, [targetSelection.path], operationId());
      invalidateFileCache(targetSelection.path);
      setExpandedKeys((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      setPendingDiscard(undefined);
      onRefresh();
      const name = pathBasename(targetSelection.path);
      actions?.showToast?.(
        targetSelection.group === "untracked" ? t("已删除 {{name}}", { name }) : t("已放弃 {{name}} 的更改", { name }),
        "info",
        2200,
      );
    } catch (cause: unknown) {
      setDiscardError(userFacingError(cause));
    } finally {
      setGitActionBusy(false);
    }
  };

  const submitComment = async (): Promise<void> => {
    const selection = selections.find((candidate) => selectionKey(candidate) === draft?.key);
    const fileDiff = draft ? fileStates[draft.key]?.diff : undefined;
    if (!selection || !fileDiff || !draft || !draftBody.trim()) return;
    setCommentLoading(true);
    setLocalError(undefined);
    try {
      const comment = await createComment(sessionId, {
        commentId: crypto.randomUUID(),
        path: selection.path,
        scope,
        side: draft.anchor.side,
        line: draft.anchor.line,
        body: draftBody.trim(),
        baseHead: fileDiff.head,
        diffHash: fileDiff.diffHash,
      }, operationId());
      setFileStates((current) => ({
        ...current,
        [draft.key]: {
          ...current[draft.key]!,
          comments: [...(current[draft.key]?.comments ?? []), comment],
        },
      }));
      setDraft(undefined);
      setDraftBody("");
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    } finally {
      setCommentLoading(false);
    }
  };

  const removeComment = async (key: string, commentId: string): Promise<void> => {
    setCommentLoading(true);
    setLocalError(undefined);
    try {
      await deleteComment(sessionId, commentId, operationId());
      setFileStates((current) => ({
        ...current,
        [key]: {
          ...current[key]!,
          comments: (current[key]?.comments ?? []).filter((comment) => comment.id !== commentId),
        },
      }));
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    } finally {
      setCommentLoading(false);
    }
  };

  const sendReviewFeedback = async (): Promise<void> => {
    if (!onSendReviewFeedback) return;
    setCommentLoading(true);
    setLocalError(undefined);
    try {
      const allComments = await listComments(sessionId);
      const active = allComments.filter((comment) => comment.status === "active");
      if (!active.length) return;
      await onSendReviewFeedback(formatReviewFeedback(active));
    } catch (cause: unknown) {
      setLocalError(userFacingError(cause));
    } finally {
      setCommentLoading(false);
    }
  };

  const stats = diffStats(effectiveSummary);
  const allFilesExpanded = selections.length > 0
    && selections.every((selection) => expandedKeys.has(selectionKey(selection)));
  const toolbarStats = isItemTab ? itemStats : { additions: stats.additions, deletions: stats.deletions };
  const toolbarAllExpanded = isItemTab ? itemStats.allExpanded : allFilesExpanded;
  const toolbarExpandDisabled = isItemTab ? itemStats.count === 0 : selections.length === 0;
  const fullScopeLabel = reviewTab === "lastRun"
    ? t("最近一轮")
    : reviewTab === "entireTask"
      ? t("整个任务")
      : t("未提交");
  const currentScopeLabel = fullScopeLabel;

  const hasMultipleRepositories = Boolean(repositories && repositories.length > 1);
  const currentRepo = repositories?.find((entry) => entry.id === selectedRepositoryId);
  const currentRepoName = currentRepo
    ? `${pathBasename(currentRepo.path) || currentRepo.id}${currentRepo.shared ? t(" · 共享") : ""}`
    : "";
  const repoMenuItems: DropdownMenuItem[] = useMemo(() => (
    (repositories ?? []).map((entry) => {
      const name = pathBasename(entry.path) || entry.id;
      const label = `${name}${entry.shared ? t(" · 共享") : ""}`;
      return {
        key: entry.id,
        label,
        checked: entry.id === selectedRepositoryId,
        disabled: entry.id === selectedRepositoryId,
        onClick: () => onSelectRepository?.(entry.id),
      };
    })
  ), [repositories, selectedRepositoryId, onSelectRepository, getLanguage()]);

  const selectReviewTab = (tab: ReviewTab) => {
    setReviewTab(tab);
    if (tab === "uncommitted" && scope !== "head") onScopeChange("head");
  };
  const scopeMenuItems: DropdownMenuItem[] = [
    {
      key: "head",
      label: t("未提交"),
      icon: <FileDiffIcon />,
      checked: reviewTab === "uncommitted",
      disabled: reviewTab === "uncommitted",
      onClick: () => selectReviewTab("uncommitted"),
    },
    {
      key: "lastRun",
      label: t("最近一轮"),
      icon: <HistoryIcon />,
      checked: reviewTab === "lastRun",
      disabled: reviewTab === "lastRun",
      onClick: () => selectReviewTab("lastRun"),
    },
    {
      key: "entireTask",
      label: t("整个任务"),
      icon: <TaskScopeIcon />,
      checked: reviewTab === "entireTask",
      disabled: reviewTab === "entireTask",
      onClick: () => selectReviewTab("entireTask"),
    },
  ];

  const moreMenuItems: DropdownMenuItem[] = [
    ...(onCreateBranch
      ? [
          {
            key: "create-branch",
            label: t("创建分支..."),
            icon: <GitBranchIcon />,
            disabled: workflowDisabled || workspaceMutationDisabled || (status?.worktreeId === null && status?.dirty === true),
            onClick: () => onCreateBranch(),
          },
        ]
      : []),
    ...(onSendReviewFeedback
      ? [
          {
            key: "send-review-feedback",
            label: t("发送审阅意见"),
            icon: <SendIcon />,
            disabled: isDraft || commentLoading || reviewFeedbackDisabled,
            onClick: () => void sendReviewFeedback(),
          },
        ]
      : []),
  ];

  return (
    <section ref={panelRef} className={`git-changes-panel${expanded ? " git-changes-panel--expanded" : ""}`} aria-label="Git Changes">
      <header className="git-changes-toolbar" aria-label={t("审查工具栏")}>
        <div className="git-changes-toolbar-left">
          {hasMultipleRepositories && (
            <DropdownMenu
              className="git-repo-dropdown"
              menuClassName="git-repo-dropdown-menu"
              label={t("Git 仓库")}
              triggerAriaLabel={t("选择 Git 仓库")}
              trigger={(
                <span className="git-repo-dropdown-trigger" title={t("切换 Git 仓库: {{currentRepoName}}", { currentRepoName })}>
                  <span className="git-repo-dropdown-label">{currentRepoName}</span>
                  <span className="dropdown-caret" aria-hidden="true">▾</span>
                </span>
              )}
              items={repoMenuItems}
            />
          )}
          {expanded || roomyToolbar ? (
            <SegmentedControl
              ariaLabel={t("Diff 范围")}
              size="xs"
              className="git-scope-tabs"
              value={reviewTab}
              options={REVIEW_SCOPE_OPTIONS}
              onChange={selectReviewTab}
            />
          ) : (
            <DropdownMenu
              className="git-scope-dropdown"
              menuClassName="git-scope-dropdown-menu"
              label={t("Diff 范围")}
              triggerAriaLabel={t("Diff 范围")}
              trigger={(
                <span className="git-scope-dropdown-trigger" title={t("切换变更范围: {{fullScopeLabel}}", { fullScopeLabel })}>
                  <span className="git-scope-dropdown-label">{currentScopeLabel}</span>
                  <span className="dropdown-caret" aria-hidden="true">▾</span>
                </span>
              )}
              items={scopeMenuItems}
            />
          )}
          <div className="git-review-stats" aria-label={t("变更统计")}>
            {isItemTab && !itemStats.statsKnown ? <span>{t("行数未完整统计")}</span> : <>
              <span className="git-review-stat git-review-stat--addition">+{toolbarStats.additions}</span>
              <span className="git-review-stat git-review-stat--deletion">-{toolbarStats.deletions}</span>
            </>}
          </div>
          {!isItemTab && expanded && (
            <div className="git-diff-view-toggle" role="group" aria-label={t("Diff 视图模式")}>
              <button
                type="button"
                className="git-diff-view-tab"
                aria-pressed={diffViewType === "unified"}
                onClick={() => setDiffViewType("unified")}
              >
                {t("统一")}
              </button>
              <button
                type="button"
                className="git-diff-view-tab"
                aria-pressed={diffViewType === "split"}
                onClick={() => setDiffViewType("split")}
              >
                {t("分栏")}
              </button>
            </div>
          )}
        </div>

        <div className="git-changes-toolbar-right">
          <DropdownMenu
            className="git-more-dropdown"
            label={t("更多操作")}
            triggerAriaLabel={t("更多操作")}
            title={t("更多操作")}
            trigger={<MoreHorizontalIcon />}
            items={moreMenuItems}
          />
          <Tooltip content={toolbarAllExpanded ? t("折叠全部差异") : t("展开全部差异")}>
            <Button
              variant="ghost"
              size="small"
              className="git-icon-button"
              icon={<ExpandIcon collapse={toolbarAllExpanded} />}
              aria-label={toolbarAllExpanded ? t("折叠全部差异") : t("展开全部差异")}
              disabled={toolbarExpandDisabled}
              onClick={() => {
                if (isItemTab) {
                  setItemExpandSignal((current) => ({
                    id: (current?.id ?? 0) + 1,
                    expand: !itemStats.allExpanded,
                  }));
                  return;
                }
                if (allFilesExpanded) {
                  setExpandedKeys(new Set());
                  return;
                }
                setExpandedKeys(new Set(selections.map(selectionKey)));
                void (async () => {
                  for (const selection of selections) await loadFile(selection);
                })();
              }}
            >
              <span className="sr-only">{toolbarAllExpanded ? t("折叠全部差异") : t("展开全部差异")}</span>
            </Button>
          </Tooltip>
          <Tooltip content={t("刷新 Git 变更")}>
            <Button
              variant="ghost"
              size="small"
              className="git-icon-button"
              icon={<RefreshIcon />}
              loading={loading || summaryLoading}
              aria-label={t("刷新 Git 变更")}
              onClick={onRefresh}
            >
              <span className="sr-only">{t("刷新 Git 变更")}</span>
            </Button>
          </Tooltip>
          {((expanded && onSendReviewFeedback) || (status && !isDraft)) && (
            <span className="git-toolbar-divider" aria-hidden="true" />
          )}
          {expanded && onSendReviewFeedback && (
            <Button
              variant="secondary"
              size="small"
              className="git-review-feedback"
              disabled={isDraft || commentLoading || reviewFeedbackDisabled}
              onClick={() => void sendReviewFeedback()}
            >
              {t("发送审阅意见")}
            </Button>
          )}
          {status && !isDraft && (
            <GitWorkflowControls
              {...(gitClient ? {
                switchBranch: gitClient.switchSessionGitBranch, readRemoteStatus: gitClient.readSessionGitRemoteStatus,
                commit: gitClient.commitSessionGit, stage: gitClient.stageSessionGit,
                suggestCommitMessage: gitClient.suggestSessionGitCommitMessage,
                fetch: gitClient.fetchSessionGit, pull: gitClient.pullSessionGit, push: gitClient.pushSessionGit,
                merge: gitClient.mergeSessionGit, mergeAbort: gitClient.abortSessionGitMerge,
                rebase: gitClient.rebaseSessionGit, rebaseContinue: gitClient.continueSessionGitRebase,
                rebaseAbort: gitClient.abortSessionGitRebase,
              } : suggestCommitMessage ? { suggestCommitMessage } : {})}
              sessionId={sessionId}
              workspaceRoot={workspaceRoot}
              status={status}
              compact={true}
              expanded={expanded}
              disabled={workflowDisabled}
              workspaceMutationDisabled={workspaceMutationDisabled}
              diffSummary={effectiveSummary?.scope === "head" ? effectiveSummary : undefined}
              readDiff={readDiff}
              openRequest={workflowOpenRequest}
              onClose={onWorkflowClose}
              onRefresh={onRefresh}
              onCreateBranch={onCreateBranch}
              modelId={modelId}
            />
          )}
        </div>
      </header>
      {props.sourceWorkspace && <p className="git-diff-empty">{t("源工作区的改动")}</p>}
      {(localError || summaryError || error) && (
        <ToastContainer
          toasts={[{
            id: `git-review-error-${localError ?? summaryError ?? error}`,
            message: (localError ?? summaryError ?? error)!,
            type: "error",
            duration: 4000,
          }]}
          onDismiss={() => {
            setLocalError(undefined);
            setSummaryError(undefined);
          }}
        />
      )}

      {isItemTab && (
        <LastTurnChanges
          key={`${sessionId}:${reviewTab}:${props.lastTurnRequest?.runId ?? props.latestRunId}:${props.lastTurnRequest?.requestId ?? ""}`}
          sessionId={sessionId}
          previousItemId={props.previousItemId}
          items={props.items ?? []}
          runId={props.lastTurnRequest?.runId ?? props.latestRunId}
          focusPath={props.lastTurnRequest?.path}
          onFeedback={onSendReviewFeedback}
          disabled={reviewFeedbackDisabled}
          entireTask={reviewTab === "entireTask"}
          expanded={expanded}
          workspaceRoot={workspaceRoot}
          onStats={handleItemStats}
          expandSignal={itemExpandSignal}
        />
      )}
      <div className="git-review-files" hidden={isItemTab}>
        {visibleGroups.map((group) => (
          <section className="git-file-group" key={group.id} aria-label={group.label}>
            <h2>{group.label} <span>{group.paths.length}</span></h2>
            {group.paths.map((path) => {
              const selection = { group: group.id, path } satisfies FileSelection;
              const key = selectionKey(selection);
              const fileExpanded = expandedKeys.has(key);
              const state = fileStates[key];
              const summaryFileStats = effectiveSummary?.fileStats?.find((item) => item.path === path);
              const fileStats = summaryFileStats ?? diffStats(state?.diff);
              const hasFileStats = summaryFileStats !== undefined || state?.diff !== undefined;
              const parsedFiles = (() => {
                if (!state?.diff?.unifiedDiff) return [];
                try { return parseDiff(state.diff.unifiedDiff); } catch { return []; }
              })();
              const staleComments = (state?.comments ?? []).filter((comment) => (
                comment.status === "stale"
              ));
              const draftAnchor = draft?.key === key ? draft.anchor : undefined;
              const workspaceTarget = resolveWorkspaceTarget(path);
              const editorPathAllowed = !editorRoots || Boolean(workspaceTarget);
              const workspacePathAllowed = editorPathAllowed;
              const contextMenuActive = fileContextMenu !== undefined
                && selectionKey(fileContextMenu.selection) === key;
              return (
                <article
                  className={`git-review-file${fileExpanded ? " git-review-file--expanded" : ""}`}
                  key={key}
                >
                  <ReviewFileHeader
                    path={path}
                    expanded={fileExpanded}
                    controlsId={`git-review-diff-${encodeURIComponent(key)}`}
                    onToggle={() => toggleFile(selection)}
                    additions={hasFileStats ? fileStats.additions : undefined}
                    deletions={hasFileStats ? fileStats.deletions : undefined}
                    contextMenuActive={contextMenuActive}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      const fallbackFocus = event.currentTarget.querySelector<HTMLElement>(".git-file-button")
                        ?? event.currentTarget;
                      setFileContextMenu({
                        selection,
                        x: event.clientX,
                        y: event.clientY,
                        element: fallbackFocus,
                      });
                    }}
                    showMoreAction={true}
                    onMoreAction={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setFileContextMenu({
                        selection,
                        x: rect.right,
                        y: rect.bottom + 4,
                        element: event.currentTarget,
                      });
                    }}
                    showEditorAction={true}
                    editorDisabled={isDraft || !editorPathAllowed}
                    editorTooltip={isDraft
                      ? t("创建聊天后可在编辑器中打开文件")
                      : editorPathAllowed
                        ? t("在编辑器中打开 {{path}}", { path })
                        : t("文件位于项目添加的文件夹之外，无法从编辑器中打开")}
                    editorTitle={editorPathAllowed
                      ? t("在编辑器中打开 {{path}}", { path })
                      : t("文件位于项目添加的文件夹之外")}
                    onOpenInEditor={() => openFileInEditor(path)}
                    showWorkspaceAction={true}
                    workspaceDisabled={!workspacePathAllowed || !actions?.openFile}
                    workspaceTooltip={workspacePathAllowed
                      ? t("在工作区打开 {{path}}", { path })
                      : t("文件位于项目添加的文件夹之外，无法在工作区打开")}
                    workspaceTitle={workspacePathAllowed
                      ? t("在工作区打开 {{path}}", { path })
                      : t("文件位于项目添加的文件夹之外")}
                    onOpenInWorkspace={() => openFileInWorkspace(workspaceTarget)}
                  />
                  {fileExpanded && (
                    <div
                      id={`git-review-diff-${encodeURIComponent(key)}`}
                      className="git-file-diff-scroll"
                    >
                      <FieldError error={state?.error} />
                      {state?.diff?.truncated && (
                        <p className="git-diff-truncated" role="status">{t("Diff 已截断")}</p>
                      )}
                      {parsedFiles.map((file) => {
                        const effectiveViewType = expanded ? diffViewType : "unified";
                        return (
                        <Diff
                          key={`${file.oldPath}:${file.newPath}`}
                          className={
                            effectiveViewType === "split"
                              ? "git-diff-split"
                              : expanded
                                ? "git-diff-unified git-diff-unified--dual"
                                : "git-diff-unified"
                          }
                          viewType={effectiveViewType}
                          diffType={file.type}
                          hunks={file.hunks}
                          tokens={tokenizeDiffHunks(file.hunks, path)}
                          gutterClassName="git-diff-line-numbers"
                          renderGutter={({ change, side, renderDefault }) => {
                            if (effectiveViewType === "split" || expanded) return renderDefault();
                            if (side === "new") return null;
                            return change.type === "insert" ? change.lineNumber : renderDefault();
                          }}
                          gutterEvents={{
                            onClick: ({ change, side }) => {
                              if (isDraft) return;
                              const anchor = change && commentAnchor(change, side);
                              if (anchor) {
                                setDraft({ key, anchor });
                                setDraftBody("");
                              }
                            },
                          }}
                          widgets={commentWidgets(
                            file.hunks.flatMap((hunk) => hunk.changes),
                            state?.comments ?? [],
                            draftAnchor,
                            <div className="review-comment-draft">
                              <textarea
                                aria-label={t("审阅评论")}
                                value={draftBody}
                                onChange={(event) => setDraftBody(event.target.value)}
                                placeholder={t("添加审阅意见…")}
                                maxLength={16_384}
                              />
                              <div>
                                <Button size="small" variant="primary" loading={commentLoading}
                                  disabled={!draftBody.trim()} onClick={() => void submitComment()}>
                                  {t("添加评论")}
                                </Button>
                                <Button size="small" variant="ghost" onClick={() => {
                                  setDraft(undefined);
                                  setDraftBody("");
                                }}>
                                  {t("取消")}
                                </Button>
                              </div>
                            </div>,
                            (commentId) => void removeComment(key, commentId),
                          )}
                        >
                          {(hunks) => hunks.flatMap((hunk) => [
                            <Decoration key={`dec:${hunk.content}`}>
                              <div className="git-hunk-decoration">
                                <code>{hunk.content}</code>
                              </div>
                            </Decoration>,
                            <Hunk key={`hunk:${hunk.content}`} hunk={hunk} />,
                          ])}
                        </Diff>
                        );
                      })}
                      {staleComments.length > 0 && (
                        <aside className="review-stale-comments" aria-label={t("过期审阅评论")}>
                          <strong>{t("过期评论")}</strong>
                          {staleComments.map((comment) => (
                            <div key={comment.id}>
                              <span>{t("{{side}} 第 {{line}} 行", { side: comment.side, line: comment.line })}</span>
                              <p>{comment.body}</p>
                              <button type="button" onClick={() => void removeComment(key, comment.id)}>{t("删除")}</button>
                            </div>
                          ))}
                        </aside>
                      )}
                      {!parsedFiles.length && !state?.error && (
                        <p className="git-diff-empty">
                          {state?.loading ? t("正在读取 Diff…") : t("该文件没有可显示的文本 Diff")}
                        </p>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </section>
        ))}
        {selections.length === 0 && (
          loading || summaryLoading ? (
            <p className="git-diff-empty" role="status">{t("正在读取…")}</p>
          ) : error || summaryError ? (
            <div className="git-review-empty" role="status">
              <strong>{t("无法读取 Git 状态")}</strong>
              <span>{t("请检查目录后刷新。")}</span>
            </div>
          ) : (
            <div className="git-review-empty" role="status">
              <strong>{t("当前范围没有变更")}</strong>
              <span>{t("可以切换范围或刷新 Git 状态。")}</span>
            </div>
          )
        )}
      </div>

      {fileContextMenu && (() => {
        const target = fileContextMenu.selection;
        const targetWorkspace = resolveWorkspaceTarget(target.path);
        const pathAllowed = !editorRoots || Boolean(targetWorkspace);
        const absolutePath = joinWorkspacePath(workspaceRoot, target.path);
        const gitMutationDisabled = isDraft || workflowDisabled || workspaceMutationDisabled || gitActionBusy;
        return (
          <ContextMenu
            x={fileContextMenu.x}
            y={fileContextMenu.y}
            label={t("文件审查操作：{{path}}", { path: target.path })}
            restoreFocusElement={fileContextMenu.element}
            onClose={() => setFileContextMenu(undefined)}
            items={buildReviewFileMenuItems({
              group: target.group,
              gitMutationDisabled,
              onStage: stageFiles ? () => void runGitFileAction("stage", target) : undefined,
              onUnstage: unstageFiles ? () => void runGitFileAction("unstage", target) : undefined,
              onDiscard: discardFiles ? () => {
                setDiscardError(undefined);
                setPendingDiscard({
                  selection: target,
                  triggerElement: fileContextMenu.element,
                });
              } : undefined,
              onOpenInWorkspace: () => openFileInWorkspace(targetWorkspace),
              openWorkspaceDisabled: !pathAllowed || !actions?.openFile,
              onOpenInEditor: () => openFileInEditor(target.path),
              openEditorDisabled: isDraft || !pathAllowed,
              onShowInFinder: actions?.showInFinder
                ? () => {
                    setLocalError(undefined);
                    void Promise.resolve(actions.showInFinder!(absolutePath)).catch((cause: unknown) => {
                      setLocalError(userFacingError(cause));
                    });
                  }
                : undefined,
              showInFinderDisabled: !pathAllowed,
              onQuoteToChat: inputContext
                ? () => {
                    void inputContext.add({ kind: "file", source: absolutePath });
                  }
                : undefined,
              quoteDisabled: !pathAllowed,
              onCopyRelativePath: () => void copyClipboard(target.path, t("已复制相对路径")),
              onCopyAbsolutePath: () => void copyClipboard(absolutePath, t("已复制绝对路径")),
              onCopyDiff: () => void copyFileDiff(target),
            })}
          />
        );
      })()}

      <ConfirmDialog
        open={Boolean(pendingDiscard)}
        isDestructive={true}
        busy={gitActionBusy}
        error={discardError}
        title={pendingDiscard?.selection.group === "untracked" ? t("删除未跟踪文件？") : t("放弃更改？")}
        confirmLabel={pendingDiscard?.selection.group === "untracked" ? t("永久删除") : t("放弃更改")}
        description={pendingDiscard && (
          <>
            <p style={{ margin: 0 }}>
              {pendingDiscard.selection.group === "untracked"
                ? t("将从工作区磁盘永久删除以下未跟踪文件：")
                : t("将把以下文件恢复至最近一次暂存或 HEAD 状态，未暂存的修改将全部丢失：")}
            </p>
            <code className="git-discard-file-path">{pendingDiscard.selection.path}</code>
            <p className="git-discard-warning">
              {pendingDiscard.selection.group === "untracked"
                ? t("注意：此文件尚未加入 Git 历史，删除后无法通过 Git 恢复。")
                : t("此操作会直接覆盖当前工作区文件，且无法撤销。")}
            </p>
          </>
        )}
        getFallbackFocus={() => pendingDiscard?.triggerElement ?? null}
        onCancel={() => {
          if (!gitActionBusy) {
            setPendingDiscard(undefined);
            setDiscardError(undefined);
          }
        }}
        onConfirm={() => void confirmDiscard()}
      />
    </section>
  );
}

function commentAnchor(change: ChangeData, side?: "old" | "new"): CommentAnchor | undefined {
  if (change.type === "insert") return { side: "new", line: change.lineNumber };
  if (change.type === "delete") return { side: "old", line: change.lineNumber };
  if (side === "old") return { side, line: change.oldLineNumber };
  return { side: "new", line: change.newLineNumber };
}

function commentWidgets(
  changes: readonly ChangeData[],
  comments: readonly ReviewComment[],
  draftAnchor: CommentAnchor | undefined,
  draft: ReactNode,
  onDelete: (commentId: string) => void,
): Record<string, ReactNode> {
  const widgets: Record<string, ReactNode> = {};
  for (const change of changes) {
    const anchors = change.type === "normal"
      ? [commentAnchor(change, "old"), commentAnchor(change, "new")]
      : [commentAnchor(change)];
    const anchored = comments.filter((comment) => (
      comment.status === "active"
      && anchors.some((anchor) => anchor?.side === comment.side && anchor?.line === comment.line)
    ));
    const hasDraft = draftAnchor && anchors.some((anchor) => (
      anchor?.side === draftAnchor.side && anchor.line === draftAnchor.line
    ));
    if (!anchored.length && !hasDraft) continue;
    widgets[getChangeKey(change)] = (
      <div className="review-comment-widget">
        {anchored.map((comment) => (
          <div className="review-comment" key={comment.id}>
            <p>{comment.body}</p>
            <button type="button" onClick={() => onDelete(comment.id)}>{t("删除")}</button>
          </div>
        ))}
        {hasDraft ? draft : null}
      </div>
    );
  }
  return widgets;
}
