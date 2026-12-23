import { highlightText, clearHighlights } from "./find-text.js";
import type { InputReference } from "../../../shared/input-context.js";
import { removeInlineReferenceTokenById } from "../../../shared/inline-references.js";
import {
  formatDegradationNotice,
  mergePastedQueryIntoDraft,
  type QueryClipboardPayload,
} from "../../../shared/query-clipboard.js";
import {
  clearQueryClipboardMirror,
  consumeRecentShiftPaste,
  extractSelectedQueryFromBubble,
  markShiftPasteIfMatching,
  readQueryFromClipboardEvent,
  resolvePastedQueryReferences,
  writeQueryToClipboard,
} from "../query-clipboard.js";
import { AssistantAnnotationOverlay } from "./ExcerptAnnotations.js";
import {
  InlineReferenceProse,
  InputReferenceCards,
  isInlineReference,
  isShelfReference,
  useInputContext,
  useReferenceActivation,
} from "./InputContext.js";
import { InlineRichEditor } from "./InlineRichEditor.js";
import { ToolTextView } from "./ToolTextView.js";
import { LiveActivityLine } from "./LiveActivityLine.js";
import { useBackgroundTaskOpener, useShellBackgroundMover } from "./background-task-opener.js";
import type { LiveThinking, LiveThinkingMap } from "../live-thinking.js";
import type { LiveApprovalReview, LiveApprovalReviewMap } from "../live-approval-review.js";
import { BrowserToolBody, McpPluginNamesContext, McpToolBody, browserPageHost, mcpToolTitle, toolAttachments, useToolContentPreview } from "./McpToolDetails.js";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox.js";
import { toolFilePaths } from "./ResultFiles.js";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, SyntheticEvent } from "react";
import type { ReactNode } from "react";
import stripAnsi from "strip-ansi";
import {
  artifactPath,
  useArtifacts,
  useNearViewport,
  usePreviewUrl,
  type ArtifactActions,
  type WorkspaceFilePosition,
} from "./ArtifactContext.js";
import { isAbsoluteFilesystemPath, joinWorkspacePath } from "../platform.js";

import type {
  ApprovalRequest,
  Item,
  ModelOption,
  ResponseActionState,
  ResponseFeedbackValue,
  Run,
  SessionCheckpoint,
  ToolApprovalReview,
  ToolCall,
} from "../contracts.js";
import { parseStructuredReviewFindings, type StructuredReviewFinding } from "./review-findings.js";
import type { AgentSummary } from "../../../shared/collaboration.generated.js";
import { terminalRunPresentation } from "../session-state.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { ApprovalRecoveryBanner } from "./ApprovalRecoveryBanner.js";
import { DropdownMenu } from "./DropdownMenu.js";
import { CopyIcon, CheckmarkIcon, AutomationsIcon, ChevronDownIcon, GlobeIcon } from "./MenuIcons.js";
import { ForkIcon } from "./ForkIcon.js";
import { TurnResults } from "./TurnResults.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { DiffViewer, parseMultiFileDiff } from "./DiffViewer.js";
import { AutomationToolCard } from "./automations/AutomationToolCard.js";
import { Tooltip } from "./Tooltip.js";
import { ToastContainer } from "./ToastContainer.js";
import { SkillIcon, AgentIcon as SubagentToolIcon, MemoryIcon, ChatHistoryIcon } from "./InputPicker.js";
import { SkillDetailDialog } from "./settings/SkillDetailDialog.js";
import { useFeedScroll } from "./useFeedScroll.js";
import { useFeedVirtualization } from "./useFeedVirtualization.js";
import { ContextCompactionRow } from "./ContextCompactionRow.js";
import { ModelFailureNotice, ModelRetryRow } from "./ModelRetryRow.js";
import { modelFailurePresentation, totalModelRetries } from "../model-retry.js";
import { HookActivityRows } from "./HookActivityRows.js";
import { ConversationRunRail } from "./ConversationRunRail.js";
import type { ContextCompactionActivity, ModelRetryActivity } from "../../../shared/context.generated.js";
import type { GoalActivity } from "../../../shared/goals.js";
import { GoalActivityMarkers, GoalRunMarker } from "./goals/GoalFeedMarkers.js";
import { TeamRunMarker } from "./teams/TeamFeedMarkers.js";
import {
  TeamToolItem,
  isTeamCoordinationTool,
  isTeamTool,
  teamToolIcon,
  teamToolSummary,
} from "./teams/TeamToolFeed.js";
import { GoalMarkIcon } from "./goals/GoalIcons.js";
import { isTodoToolItem } from "../todo-progress.js";
import {
  buildSearchTextResults,
  initialVisibleFileCount,
  type SearchTextFileGroup,
  type SearchTextHitView,
  type SearchTextMatch,
} from "./search-text-results.js";
import { t, getLanguage, wordSpace } from "../../../shared/i18n/index.js";
import { useLanguage } from "../i18n.js";
export { isFeedAtBottom } from "./useFeedScroll.js";


type FeedbackHandler = (
  itemId: string,
  feedback: ResponseFeedbackValue | null,
) => Promise<void>;
type RegenerateHandler = (run: Run) => Promise<void>;
type EditResendHandler = (run: Run, editedInput: string, references?: string[]) => Promise<boolean | void>;

interface Props {
  searchTarget?: { itemId: string; query: string; occurrence: number; revision: number } | undefined;
  contextCompactions?: readonly ContextCompactionActivity[] | undefined;
  modelRetries?: readonly ModelRetryActivity[] | undefined;
  goalActivities?: readonly GoalActivity[] | undefined;
  /** Live-only reasoning summaries by Run id; absent entries fall back to the current action. */
  liveThinking?: LiveThinkingMap | undefined;
  /** Live-only auto-review progress by Run id. */
  liveApprovalReview?: LiveApprovalReviewMap | undefined;
  onOpenModelSettings?: (() => void) | undefined;
  items: Item[];
  resultItems?: Item[];
  runs: Run[];
  allRuns?: Run[] | undefined;
  onEnsureItemMounted?: ((itemId: string) => Promise<boolean>) | undefined;
  models?: readonly ModelOption[] | undefined;
  workspaceRoot?: string;
  responseActionState?: ResponseActionState;
  pendingFeedbackItemIds?: ReadonlySet<string>;
  revisionSubmitting?: boolean;
  approvals: ApprovalRequest[];
  approvalLoadError?: string | undefined;
  loadingPendingApprovals?: boolean | undefined;
  onRetryLoadPending?: (() => void) | undefined;
  onFeedback?: FeedbackHandler;
  onFork?: ((item: Item) => void) | undefined;
  checkpointsByRunId?: ReadonlyMap<string, SessionCheckpoint> | undefined;
  onRewindCheckpoint?: ((checkpoint: SessionCheckpoint) => void) | undefined;
  onAdoptReviewFinding?: ((finding: StructuredReviewFinding) => void) | undefined;
  onAddReviewFindingComment?: ((finding: StructuredReviewFinding) => void) | undefined;
  onLoadOlder?: (() => void) | undefined;
  loadingOlder?: boolean;
  onRegenerate?: RegenerateHandler;
  onEditResend?: EditResendHandler;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  onOpenHistoryMatch?: ((target: { sessionId: string; itemId?: string | undefined; query?: string | undefined }) => void) | undefined;
  onOpenPlan?: (() => void) | undefined;
  agents?: AgentSummary[] | undefined;
  onOpenSubagent?: ((target?: { id?: string | undefined; taskName?: string | undefined }) => void) | undefined;
  allowFeedback?: boolean | undefined;
  allowRegenerate?: boolean | undefined;
  allowEditResend?: boolean | undefined;
  showTeamRunMarkers?: boolean | undefined;
}

interface Segment {
  user: Item | undefined;
  process: ProcessEntry[];
  response: Item[];
  retries: readonly ModelRetryActivity[];
}

type ProcessEntry =
  | { kind: "item"; item: Item }
  | { kind: "compaction"; activity: ContextCompactionActivity }
  | { kind: "retry"; activity: ModelRetryActivity };
const EMPTY_COMPACTIONS: readonly ContextCompactionActivity[] = [];
const EMPTY_RETRIES: readonly ModelRetryActivity[] = [];
const EMPTY_GOAL_ACTIVITIES: readonly GoalActivity[] = [];
const EMPTY_MODELS: readonly ModelOption[] = [];
const EMPTY_ITEMS: Item[] = [];

function shallowEqualArray<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>([
  "queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing",
]);

const LIVE_RUN_STATUSES = new Set<Run["status"]>(["running", "finalizing"]);

const TERMINAL_RUN_STATUSES = new Set<Run["status"]>([
  "stopped", "succeeded", "failed", "canceled", "interrupted",
]);

const EMPTY_RESPONSE_ACTION_STATE: ResponseActionState = {
  feedback: [],
  revisions: [],
};
const EMPTY_PENDING_FEEDBACK = new Set<string>();
const NOOP_FEEDBACK: FeedbackHandler = async () => {};
const NOOP_REGENERATE: RegenerateHandler = async () => {};
const NOOP_EDIT_RESEND: EditResendHandler = async () => {};


export const ExecutionFeed = memo(function ExecutionFeed({
  searchTarget,
  contextCompactions = EMPTY_COMPACTIONS,
  modelRetries = EMPTY_RETRIES,
  goalActivities = EMPTY_GOAL_ACTIVITIES,
  liveThinking,
  liveApprovalReview,
  onOpenModelSettings,
  items,
  resultItems = items,
  runs,
  allRuns,
  onEnsureItemMounted,
  models = EMPTY_MODELS,
  workspaceRoot = "",
  responseActionState = EMPTY_RESPONSE_ACTION_STATE,
  pendingFeedbackItemIds = EMPTY_PENDING_FEEDBACK,
  revisionSubmitting = false,
  approvals,
  approvalLoadError,
  loadingPendingApprovals,
  onRetryLoadPending,
  onFeedback = NOOP_FEEDBACK,
  onFork,
  checkpointsByRunId,
  onRewindCheckpoint,
  onAdoptReviewFinding,
  onAddReviewFindingComment,
  onLoadOlder,
  loadingOlder = false,
  onRegenerate = NOOP_REGENERATE,
  onEditResend = NOOP_EDIT_RESEND,
  onOpenFile,
  onOpenHistoryMatch,
  onOpenPlan,
  agents,
  onOpenSubagent,
  allowFeedback = true,
  allowRegenerate = true,
  allowEditResend = true,
  showTeamRunMarkers = true,
}: Props) {
  useLanguage();
  const {
    feedRef, contentRef, atBottom, following, scheduleFollow, jumpToBottom, pauseFollowing,
    handleScroll, handleWheel, handleKeyDown, handlePointerDown, handleTouchStart, handleTouchMove,
  } = useFeedScroll(items.length > 0, {
    onLoadOlder,
    loadingOlder,
    firstItemId: items[0]?.id,
  });

  useLayoutEffect(scheduleFollow, [items, runs, contextCompactions, modelRetries, responseActionState.revisions, scheduleFollow]);

  const supersededRunIds = useMemo(
    () => new Set(responseActionState.revisions.map((revision) => revision.sourceRunId)),
    [responseActionState.revisions],
  );
  const feedbackByItemId = useMemo(
    () => new Map(responseActionState.feedback.map((entry) => [entry.itemId, entry.value])),
    [responseActionState.feedback],
  );
  const latestVisibleRun = useMemo(
    () => [...runs].reverse().find((run) => !supersededRunIds.has(run.id)),
    [runs, supersededRunIds],
  );
  const hasActiveRun = useMemo(
    () => runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status)),
    [runs],
  );
  const searchQueries = useSearchTextQueries(items);

  useEffect(() => {
    if (!searchTarget) { clearHighlights("eidos-chat-find"); return; }
    pauseFollowing();
    const element = document.getElementById(`item-${searchTarget.itemId}`);
    if (!element) return;
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
    }
    const body = element.querySelector<HTMLElement>(".eidos-chat-prose");
    const matchCount = body ? highlightText(body, searchTarget.query, searchTarget.occurrence) : 0;
    if (matchCount === 0) {
      element.scrollIntoView?.({ block: "center", inline: "nearest" });
    }
    return () => clearHighlights("eidos-chat-find");
  }, [searchTarget, items]);

  const runsById = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const itemGroups = useMemo(
    // Step progress lives only in the tray above the Composer; update_todos calls
    // never appear in the Feed, successful or not.
    () => groupItemsByRun(items.filter((item) => !isTodoToolItem(item))).filter(({ runId }) => (
      !supersededRunIds.has(runId)
      || items.some((item) => item.runId === runId && item.id === searchTarget?.itemId)
    )),
    [items, supersededRunIds, searchTarget?.itemId],
  );
  const forcedVirtualRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of runs) {
      if (ACTIVE_RUN_STATUSES.has(run.status)) ids.add(run.id);
    }
    for (const approval of approvals) {
      ids.add(approval.runId);
    }
    if (searchTarget?.itemId) {
      const hit = items.find((item) => item.id === searchTarget.itemId);
      if (hit) ids.add(hit.runId);
    }
    return ids;
  }, [runs, approvals, items, searchTarget?.itemId]);
  const virtualization = useFeedVirtualization(feedRef, itemGroups, following, forcedVirtualRunIds);
  const compactionsByRunId = useMemo(() => {
    const grouped = new Map<string, ContextCompactionActivity[]>();
    for (const activity of contextCompactions) {
      const bucket = grouped.get(activity.runId);
      if (bucket) bucket.push(activity);
      else grouped.set(activity.runId, [activity]);
    }
    return grouped;
  }, [contextCompactions]);
  const retriesByRunId = useMemo(() => {
    const grouped = new Map<string, ModelRetryActivity[]>();
    for (const activity of modelRetries) {
      const bucket = grouped.get(activity.runId);
      if (bucket) bucket.push(activity);
      else grouped.set(activity.runId, [activity]);
    }
    return grouped;
  }, [modelRetries]);
  const goalActivitiesByRunId = useMemo(() => {
    const grouped = new Map<string, GoalActivity[]>();
    for (const activity of goalActivities) {
      if (!activity.runId) continue;
      const bucket = grouped.get(activity.runId);
      if (bucket) bucket.push(activity);
      else grouped.set(activity.runId, [activity]);
    }
    return grouped;
  }, [goalActivities]);
  const segmentCacheRef = useRef(
    new Map<string, { items: Item[]; compactions: readonly ContextCompactionActivity[]; retries: readonly ModelRetryActivity[]; working: boolean; segments: Segment[] }>(),
  );
  const resultItemsCacheRef = useRef(new Map<string, Item[]>());

  const resultItemsByRunId = useMemo(() => {
    const grouped = new Map<string, Item[]>();
    for (const item of resultItems) {
      let bucket = grouped.get(item.runId);
      if (!bucket) {
        bucket = [];
        grouped.set(item.runId, bucket);
      }
      bucket.push(item);
    }
    const nextCache = new Map<string, Item[]>();
    for (const [runId, bucket] of grouped) {
      const previous = resultItemsCacheRef.current.get(runId);
      if (previous && shallowEqualArray(previous, bucket)) {
        nextCache.set(runId, previous);
      } else {
        nextCache.set(runId, bucket);
      }
    }
    resultItemsCacheRef.current = nextCache;
    return nextCache;
  }, [resultItems]);

  return (
    <div className="feed-shell">
      <ConversationRunRail
        runs={allRuns ?? runs}
        items={items}
        resultItems={resultItems}
        supersededRunIds={supersededRunIds}
        contextCompactions={contextCompactions}
        feedRef={feedRef}
        pauseFollowing={pauseFollowing}
        onEnsureItemMounted={onEnsureItemMounted}
      />
      {approvalLoadError && onRetryLoadPending && (
        <ApprovalRecoveryBanner
          error={approvalLoadError}
          loading={loadingPendingApprovals}
          onRetry={onRetryLoadPending}
        />
      )}
      <section
        ref={feedRef}
        className="feed"
        data-following-bottom={following}
        aria-label="Execution Feed"
        aria-live="polite"
        onScroll={handleScroll}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
      >
        <SearchTextQueriesContext.Provider value={searchQueries}>
        <div className="feed-content" ref={contentRef}>
          {loadingOlder && (
            <div className="feed-loading-older" role="status" aria-live="polite">
              <span className="feed-loading-spinner" aria-hidden="true" />
              <span>{t("正在读取历史…")}</span>
            </div>
          )}
          {itemGroups.map(({ runId, items: runItems }, groupIndex) => {
            const run = runsById.get(runId);
            if (!run) return null;
            if (!virtualization.isMounted(groupIndex, runId)) {
              return (
                <div
                  key={runId}
                  className="feed-run-placeholder"
                  data-run-anchor={runId}
                  data-virtualized="true"
                  style={{ height: `${virtualization.heightFor(runId)}px` }}
                  aria-hidden="true"
                />
              );
            }
            const runCompactions = compactionsByRunId.get(runId) ?? EMPTY_COMPACTIONS;
            const runRetries = retriesByRunId.get(runId) ?? EMPTY_RETRIES;
            const runGoalActivities = goalActivitiesByRunId.get(runId) ?? EMPTY_GOAL_ACTIVITIES;
            const cachedSegmentEntry = segmentCacheRef.current.get(runId);
            const working = !TERMINAL_RUN_STATUSES.has(run.status);
            let segments: Segment[];
            if (
              cachedSegmentEntry
              && cachedSegmentEntry.working === working
              && shallowEqualArray(cachedSegmentEntry.items, runItems)
              && shallowEqualArray(cachedSegmentEntry.compactions, runCompactions)
              && shallowEqualArray(cachedSegmentEntry.retries, runRetries)
            ) {
              segments = cachedSegmentEntry.segments;
            } else {
              segments = splitRunIntoSegments(runItems, runCompactions, runRetries, working);
              segmentCacheRef.current.set(runId, { items: runItems, compactions: runCompactions, retries: runRetries, working, segments });
            }
            const runResultItems = resultItemsByRunId.get(runId) ?? EMPTY_ITEMS;
            const canReviseRun = !run.inherited && latestVisibleRun?.id === run.id
              && (!run.goalOrigin || run.goalOrigin.trigger === "user_input") && !run.teamOrigin
              && TERMINAL_RUN_STATUSES.has(run.status)
              && !hasActiveRun
              && !revisionSubmitting;
            const modelName = models.find((model) => model.id === run.modelId)?.name ?? run.remoteModelId ?? run.modelId;
            return (
              <div key={runId} className="feed-run-group" data-run-group={runId} ref={virtualization.measureRef(runId)}>
                <div className="feed-run-anchor" data-run-anchor={runId} aria-hidden="true" />
                <GoalRunMarker origin={run.goalOrigin} />
                {showTeamRunMarkers && <TeamRunMarker origin={run.teamOrigin} />}
                {segments.map((segment, index) => (
                  <RunSegment
                    key={`${runId}:${segment.user?.id ?? index}`}
                    segment={segment}
                    run={run}
                    resultItems={runResultItems}
                    modelName={modelName}
                    models={models}
                    workspaceRoot={workspaceRoot}
                    isLast={index === segments.length - 1}
                    canReviseRun={canReviseRun}
                    feedbackByItemId={feedbackByItemId}
                    pendingFeedbackItemIds={pendingFeedbackItemIds}
                    revisionSubmitting={revisionSubmitting}
                    approvals={approvals}
                    onFeedback={onFeedback}
                    onFork={onFork}
                    checkpoint={checkpointsByRunId?.get(run.id)}
                    rewindDisabled={hasActiveRun}
                    onRewindCheckpoint={onRewindCheckpoint}
                    onAdoptReviewFinding={onAdoptReviewFinding}
                    onAddReviewFindingComment={onAddReviewFindingComment}
                    onRegenerate={onRegenerate}
                    onEditResend={onEditResend}
                    onOpenFile={onOpenFile}
                    onOpenHistoryMatch={onOpenHistoryMatch}
                    onOpenPlan={onOpenPlan}
                    agents={agents}
                    onOpenSubagent={onOpenSubagent}
                    allowFeedback={allowFeedback}
                    allowRegenerate={allowRegenerate}
                    allowEditResend={allowEditResend}
                    isSearchTarget={searchTarget?.itemId === segment.user?.id}
                    searchItemId={searchTarget?.itemId}
                    thinking={liveThinking?.[runId]}
                    approvalReview={liveApprovalReview?.[runId]}
                  />
                ))}
                <RunNotice run={run} retry={runRetries.at(-1)} onOpenModelSettings={onOpenModelSettings} />
                <GoalActivityMarkers activities={runGoalActivities} />
                <HookActivityRows run={run} />
              </div>
            );
          })}
        </div>
        </SearchTextQueriesContext.Provider>
      </section>
      <button
        className="feed-jump-to-bottom"
        type="button"
        aria-label={t("滚动到最新内容")}
        hidden={atBottom}
        onClick={jumpToBottom}
      >
        <span aria-hidden="true">↓</span>
      </button>
    </div>
  );
});

const RunSegment = memo(function RunSegment({
  segment,
  run,
  resultItems,
  modelName,
  models,
  workspaceRoot,
  isLast,
  canReviseRun,
  feedbackByItemId,
  pendingFeedbackItemIds,
  revisionSubmitting,
  approvals,
  onFeedback,
  onFork,
  checkpoint,
  rewindDisabled = false,
  onRewindCheckpoint,
  onAdoptReviewFinding,
  onAddReviewFindingComment,
  onRegenerate,
  onEditResend,
  onOpenFile,
  onOpenHistoryMatch,
  onOpenPlan,
  agents,
  onOpenSubagent,
  allowFeedback = true,
  allowRegenerate = true,
  allowEditResend = true,
  isSearchTarget = false,
  searchItemId,
  thinking,
  approvalReview,
}: {
  segment: Segment;
  run: Run;
  resultItems: Item[];
  modelName: string;
  models?: readonly ModelOption[] | undefined;
  workspaceRoot?: string | undefined;
  isLast: boolean;
  canReviseRun: boolean;
  feedbackByItemId: ReadonlyMap<string, ResponseFeedbackValue>;
  pendingFeedbackItemIds: ReadonlySet<string>;
  revisionSubmitting: boolean;
  approvals: ApprovalRequest[];
  onFeedback: FeedbackHandler;
  onFork?: ((item: Item) => void) | undefined;
  checkpoint?: SessionCheckpoint | undefined;
  rewindDisabled?: boolean | undefined;
  onRewindCheckpoint?: ((checkpoint: SessionCheckpoint) => void) | undefined;
  onAdoptReviewFinding?: ((finding: StructuredReviewFinding) => void) | undefined;
  onAddReviewFindingComment?: ((finding: StructuredReviewFinding) => void) | undefined;
  onRegenerate: RegenerateHandler;
  onEditResend: EditResendHandler;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  onOpenHistoryMatch?: ((target: { sessionId: string; itemId?: string | undefined; query?: string | undefined }) => void) | undefined;
  onOpenPlan?: (() => void) | undefined;
  agents?: AgentSummary[] | undefined;
  onOpenSubagent?: ((target?: { id?: string | undefined; taskName?: string | undefined }) => void) | undefined;
  allowFeedback?: boolean | undefined;
  allowRegenerate?: boolean | undefined;
  allowEditResend?: boolean | undefined;
  isSearchTarget?: boolean | undefined;
  searchItemId?: string | undefined;
  thinking?: LiveThinking | undefined;
  approvalReview?: LiveApprovalReview | undefined;
}) {
  useLanguage();
  const mcpNames = useContext(McpPluginNamesContext);
  const searchQueries = useContext(SearchTextQueriesContext);
  // Hidden observations still determine which assistant messages are progress.
  const visibleProcess = segment.process.filter((entry) => {
    if (entry.kind !== "item") return true;
    const item = entry.item;
    if (!item.toolCall || !["write_stdin", "control_shell"].includes(item.toolCall.toolName)) return true;
    const data = objectField(parseObject(item.toolCall.resultJson), "data");
    return item.status === "failed" && !stringField(data, "executionStatus");
  });
  // One live line ends a running Run (or an auto-review / approval-sync wait).
  // Human approval cards, question prompts, sub-agent waits, retries, compaction,
  // and streamed final text already carry their own visible status.
  const runPendingApproval = approvals.find((request) => request.runId === run.id);
  const isHumanApprovalReady = run.status === "waiting_approval"
    && run.approvalMode !== "full_access"
    && Boolean(runPendingApproval)
    && (
      run.approvalMode !== "auto_review"
      || Boolean(runPendingApproval?.reviewFallback)
      || Boolean(runPendingApproval?.requiresHumanConfirmation)
    );
  const isAutoReviewing = run.status === "waiting_approval"
    && run.approvalMode === "auto_review"
    && !isHumanApprovalReady;
  const isSyncingApproval = run.status === "waiting_approval"
    && run.approvalMode !== "full_access"
    && run.approvalMode !== "auto_review"
    && !runPendingApproval;
  const stageBusy = segment.retries.at(-1)?.status === "waiting"
    || segment.retries.at(-1)?.status === "requesting"
    || segment.process.some((entry) => entry.kind === "compaction" && entry.activity.status === "running");
  // A Run waiting for background commands shows its own wait line instead.
  const showLive = isLast
    && run.waitingFor !== "background_tasks"
    && (LIVE_RUN_STATUSES.has(run.status) || isAutoReviewing || isSyncingApproval)
    && segment.response.length === 0
    && !stageBusy;
  const processNodes = groupProcessEntries(visibleProcess);
  // A standalone tool row already names and animates its own action, so the live
  // line only repeats a tool that is hidden inside a collapsed group.
  const groupedActiveTool = showLive && !isAutoReviewing && !isSyncingApproval
    ? processNodes.flatMap((node) => (node.kind === "tools" || node.kind === "images" ? node.items : []))
      .reverse().find((item) => !item.inherited && item.status === "in_progress")
    : undefined;
  const standaloneToolRunning = showLive && !isAutoReviewing && !isSyncingApproval && !groupedActiveTool && processNodes.some((node) => (
    node.kind === "item" && isToolEntryItem(node.item) && !node.item.inherited && node.item.status === "in_progress"
  ));
  // A tool finishing after the summary arrived means the model has moved on; the
  // summary no longer says what is happening, so fall back until the next one.
  const currentThinking = thinking && !segment.process.some((entry) => (
    entry.kind === "item" && isToolEntryItem(entry.item) && entry.item.status !== "in_progress"
    && entry.item.completedAt !== undefined && entry.item.completedAt > thinking.receivedAt
  )) ? thinking : undefined;
  const liveIconKind: "mark" | "shield" = isAutoReviewing || isSyncingApproval ? "shield" : "mark";
  const liveText = isAutoReviewing
    ? autoReviewStageText(approvalReview)
    : isSyncingApproval
      ? t("正在同步待审批请求…")
      : currentThinking?.title
        ?? (groupedActiveTool?.toolCall ? activeToolText(groupedActiveTool.toolCall, agents, mcpNames, false, searchQueries) : undefined)
        ?? (standaloneToolRunning ? t("正在执行") : undefined)
        ?? (run.status === "finalizing" ? t("正在整理回复") : t("正在思考"));

  return (
    <>
      {segment.user && (
        <UserMessage
          item={segment.user}
          run={run}
          canEdit={isLast && canReviseRun && allowEditResend}
          revisionSubmitting={revisionSubmitting}
          onEditResend={onEditResend}
          isSearchTarget={isSearchTarget}
        />
      )}
      {visibleProcess.length > 0 && (
        <ProcessGroup
          run={run}
          retries={segment.retries}
          containsSearchTarget={searchItemId !== undefined
            && visibleProcess.some((entry) => entry.kind === "item" && entry.item.id === searchItemId)}
        >
          {processNodes.map((node) => {
            if (node.kind === "compaction") {
              return <ContextCompactionRow key={`compaction:${node.activity.requestId}`} activity={node.activity} run={run} />;
            }
            if (node.kind === "retry") {
              return <ModelRetryRow key={`retry:${node.activity.requestGroupId}`} activity={node.activity} run={run} models={models} />;
            }
            const renderItem = (item: Item) => (
              <ProcessItem
                key={item.id}
                item={item}
                run={run}
                approval={approvals.find((request) => request.itemId === item.id)}
                onOpenFile={onOpenFile}
                onOpenHistoryMatch={onOpenHistoryMatch}
                agents={agents}
                onOpenSubagent={onOpenSubagent}
              />
            );
            if (node.kind === "item") return renderItem(node.item);
            if (node.kind === "images") {
              return <ViewImageGroup key={`images:${node.items[0]!.id}`} items={node.items} liveLineShown={showLive} />;
            }
            return (
              <ToolGroup
                key={`tools:${node.items[0]!.id}`}
                items={node.items}
                needsApproval={run.approvalMode !== "full_access"
                  && node.items.some((item) => approvals.some((request) => request.itemId === item.id))}
                containsSearchTarget={searchItemId !== undefined && node.items.some((item) => item.id === searchItemId)}
                agents={agents}
                liveLineShown={showLive}
              >
                {node.items.map(renderItem)}
              </ToolGroup>
            );
          })}
        </ProcessGroup>
      )}
      {showLive && (
        <LiveActivityLine
          text={liveText}
          thinking={isAutoReviewing || isSyncingApproval ? undefined : currentThinking}
          iconKind={liveIconKind}
          approvalReview={isAutoReviewing ? approvalReview : undefined}
        />
      )}
      {segment.response.map((item, index) => {
        if (item.toolCall?.toolName === "write_plan") {
          return (
            <PlanResponseItem
              key={item.id}
              item={item}
              onOpenPlan={onOpenPlan}
            />
          );
        }
        return (
          <AssistantMessage
            key={item.id}
            item={item}
            run={run}
            modelName={modelName}
            workspaceRoot={workspaceRoot}
            feedback={feedbackByItemId.get(item.id)}
            feedbackPending={pendingFeedbackItemIds.has(item.id)}
            canRegenerate={allowRegenerate && isLast && index === segment.response.length - 1 && canReviseRun}
            allowFeedback={allowFeedback && !item.inherited}
            isFinal={isLast && index === segment.response.length - 1 && TERMINAL_RUN_STATUSES.has(run.status)}
            showTurnResults={isLast
              && index === segment.response.length - 1
              && TERMINAL_RUN_STATUSES.has(run.status)
              && segment.response.every((responseItem) => responseItem.status !== "in_progress")}
            resultItems={resultItems}
            showTextChanges={true}
            revisionSubmitting={revisionSubmitting}
            onFeedback={onFeedback}
            onFork={onFork}
            checkpoint={checkpoint}
            rewindDisabled={rewindDisabled}
            onRewindCheckpoint={onRewindCheckpoint}
            onAdoptReviewFinding={onAdoptReviewFinding}
            onAddReviewFindingComment={onAddReviewFindingComment}
            onRegenerate={onRegenerate}
          />
        );
      })}
      {isLast && run.waitingFor === "background_tasks" && (
        <BackgroundWaitLine items={segment.process.flatMap((entry) => entry.kind === "item" ? [entry.item] : [])} />
      )}
      {isLast
        && segment.response.length === 0
        && TERMINAL_RUN_STATUSES.has(run.status)
        && <TurnResults run={run} items={resultItems} showTextChanges={true} className="turn-results--standalone" />}
    </>
  );
});

/** Shown under the answer while the Run keeps its Worker for background commands. */
function BackgroundWaitLine({ items }: { items: readonly Item[] }) {
  const openBackgroundTask = useBackgroundTaskOpener();
  const waiting = items.filter((item) => {
    if (item.toolCall?.toolName !== "run_shell") return false;
    const data = objectField(parseObject(item.toolCall.resultJson), "data");
    return Boolean(stringField(data, "background")) && stringField(data, "executionStatus") === "running";
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const first = waiting[0]?.toolCall;
  const label = waiting.length > 1 ? t("等待 {{count}} 个后台任务", { count: waiting.length }) : t("等待后台任务");
  const intent = first?.displayIntent?.trim();
  const seconds = first ? Math.max(0, Math.floor((now - first.startedAt) / 1000)) : 0;
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  return (
    <button type="button" className="background-wait-line" onClick={() => openBackgroundTask?.(first?.id)}>
      <span className="agent-status-dot agent-status-dot--running" aria-hidden="true" />
      <span>{[label, intent].filter(Boolean).join(" · ")}</span>
      {first && <span className="background-wait-line__time">{elapsed}</span>}
    </button>
  );
}

/**
 * Collapsed tool and process bodies are not mounted until first opened.
 * Switching Sessions remounts the whole feed, so mounting every closed body
 * (diffs, shell output) blocks the Renderer. Once opened, the body stays
 * mounted so paging and scroll state survive collapsing it again.
 */
/** Static markup snapshots cannot open details, so they mount every body. */
export const MountCollapsedBodiesContext = createContext(false);

interface SearchTextQuery { query: string; regex: boolean }

const NO_SEARCH_TEXT_QUERIES: ReadonlyMap<string, SearchTextQuery> = new Map();

/** search_text_wait only carries a sessionId; this maps it back to the search_text that started it. */
const SearchTextQueriesContext = createContext<ReadonlyMap<string, SearchTextQuery>>(NO_SEARCH_TEXT_QUERIES);

function useSearchTextQueries(items: readonly Item[]): ReadonlyMap<string, SearchTextQuery> {
  const entries: [string, SearchTextQuery][] = [];
  for (const item of items) {
    const toolCall = item.toolCall;
    if (toolCall?.toolName !== "search_text" || !toolCall.resultJson?.includes("search_running")) continue;
    const sessionId = stringField(objectField(parseObject(toolCall.resultJson), "data"), "sessionId");
    const args = parseObject(toolCall.argumentsJson);
    const query = stringField(args, "query");
    if (sessionId && query) entries.push([sessionId, { query, regex: args.regex === true }]);
  }
  // Keep the Map identity stable so memoized tool rows only re-render when a query appears.
  const key = JSON.stringify(entries);
  return useMemo(
    () => (entries.length ? new Map(entries) : NO_SEARCH_TEXT_QUERIES),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
}

function searchTextQuery(
  toolCall: ToolCall,
  queries: ReadonlyMap<string, SearchTextQuery>,
): SearchTextQuery | undefined {
  const args = parseObject(toolCall.argumentsJson);
  if (toolCall.toolName === "search_text_wait") return queries.get(stringField(args, "sessionId"));
  const query = stringField(args, "query");
  return query ? { query, regex: args.regex === true } : undefined;
}

function useLazyDetails(initialOpen: boolean) {
  const mountAll = useContext(MountCollapsedBodiesContext);
  const [open, setOpen] = useState(initialOpen);
  const [mountedState, setMounted] = useState(initialOpen);
  const mounted = mountedState || mountAll;
  const onToggle = useCallback((event: SyntheticEvent<HTMLDetailsElement>) => {
    const next = event.currentTarget.open;
    setOpen(next);
    if (next) setMounted(true);
  }, []);
  const show = useCallback(() => {
    setOpen(true);
    setMounted(true);
  }, []);
  return { open, mounted, onToggle, show, close: () => setOpen(false) };
}

function ProcessGroup({ run, retries = EMPTY_RETRIES, containsSearchTarget = false, children }: {
  run: Run;
  retries?: readonly ModelRetryActivity[];
  containsSearchTarget?: boolean;
  children: ReactNode;
}) {
  const terminal = TERMINAL_RUN_STATUSES.has(run.status);
  const details = useLazyDetails(!terminal || containsSearchTarget);
  const prevTerminalRef = useRef(terminal);
  const [openedForSearch, setOpenedForSearch] = useState(containsSearchTarget);

  // Chat search locates the target by DOM id after this render commits, so
  // the body must mount in the same render rather than in a later effect.
  if (containsSearchTarget !== openedForSearch) {
    setOpenedForSearch(containsSearchTarget);
    if (containsSearchTarget) details.show();
  }

  useEffect(() => {
    if (!prevTerminalRef.current && terminal) {
      details.close();
    }
    prevTerminalRef.current = terminal;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal]);

  return (
    <details className="process-group" data-live={terminal ? undefined : ""} open={details.open} onToggle={details.onToggle}>
      <summary><ProcessLabel run={run} /><RetryBadge retries={retries} run={run} /></summary>
      {details.mounted && <div className="process-content">{children}</div>}
    </details>
  );
}

type ProcessNode =
  | { kind: "compaction"; activity: ContextCompactionActivity }
  | { kind: "retry"; activity: ModelRetryActivity }
  | { kind: "item"; item: Item }
  | { kind: "tools"; items: Item[] }
  | { kind: "images"; items: Item[] };

function isToolEntryItem(item: Item): boolean {
  return Boolean(item.toolCall) && item.kind !== "user_message" && item.kind !== "assistant_message";
}

/**
 * Presentation-only: two or more adjacent tool calls fold into one ToolGroup.
 * Inside such a run, two or more adjacent view_image calls become their own
 * image group; a lone view_image stays with its neighbours.
 */
export function groupProcessEntries(entries: readonly ProcessEntry[]): ProcessNode[] {
  const nodes: ProcessNode[] = [];
  let run: Item[] = [];
  const flush = () => {
    let tools: Item[] = [];
    const flushTools = () => {
      if (tools.length === 1) nodes.push({ kind: "item", item: tools[0]! });
      else if (tools.length > 1) nodes.push({ kind: "tools", items: tools });
      tools = [];
    };
    for (let index = 0; index < run.length;) {
      let end = index;
      while (end < run.length && run[end]!.toolCall?.toolName === "view_image") end += 1;
      if (end - index >= 2) {
        flushTools();
        nodes.push({ kind: "images", items: run.slice(index, end) });
        index = end;
      } else {
        tools.push(run[index]!);
        index += 1;
      }
    }
    flushTools();
    run = [];
  };
  for (const entry of entries) {
    if (entry.kind === "item" && isToolEntryItem(entry.item)) {
      run.push(entry.item);
      continue;
    }
    flush();
    nodes.push(entry.kind === "item" ? { kind: "item", item: entry.item } : entry);
  }
  flush();
  return nodes;
}

type ToolGroupKind = "read" | "image" | "search" | "web" | "edit" | "shell" | "team" | "other";

function toolGroupKind(toolName: string): ToolGroupKind {
  if (toolName === "run_shell") return "shell";
  if (["read_file", "read_file_range"].includes(toolName)) return "read";
  if (toolName === "view_image") return "image";
  if (["search_text", "search_text_wait", "search_history", "tool_search", "web_search"].includes(toolName)) return "search";
  if (toolName === "web_fetch") return "web";
  if (["write_file", "apply_patch", "delete_file"].includes(toolName)) return "edit";
  if (isTeamTool(toolName)) return "team";
  return "other";
}

export function summarizeToolGroup(items: readonly Item[]): { parts: Array<{ kind: ToolGroupKind; text: string }>; failed: number } {
  const counts: Record<ToolGroupKind, number> = { read: 0, image: 0, search: 0, web: 0, edit: 0, shell: 0, team: 0, other: 0 };
  const editedPaths = new Set<string>();
  let editsWithoutPath = 0;
  let failed = 0;
  for (const item of items) {
    const toolCall = item.toolCall!;
    const kind = toolGroupKind(toolCall.toolName);
    if (item.status === "failed") failed += 1;
    if (kind === "edit") {
      const paths = toolFilePaths(toolCall);
      if (paths.length === 0) editsWithoutPath += 1;
      paths.forEach((path) => editedPaths.add(path));
    } else {
      counts[kind] += 1;
    }
  }
  counts.edit = editedPaths.size + editsWithoutPath;
  const parts: Array<{ kind: ToolGroupKind; text: string }> = [];
  if (counts.read) parts.push({ kind: "read", text: t("读取 {{count}} 个文件", { count: counts.read }) });
  if (counts.image) parts.push({ kind: "image", text: t("查看 {{count}} 张图像", { count: counts.image }) });
  if (counts.search) parts.push({ kind: "search", text: t("搜索 {{count}} 次", { count: counts.search }) });
  if (counts.web) parts.push({ kind: "web", text: t("读取 {{count}} 个网页", { count: counts.web }) });
  if (counts.edit) parts.push({ kind: "edit", text: t("编辑 {{count}} 个文件", { count: counts.edit }) });
  if (counts.shell) parts.push({ kind: "shell", text: t("运行 {{count}} 条命令", { count: counts.shell }) });
  if (counts.team) parts.push({ kind: "team", text: t("团队协作 {{count}} 次", { count: counts.team }) });
  if (counts.other) parts.push({ kind: "other", text: parts.length ? t("其他 {{count}} 项工具", { count: counts.other }) : t("调用 {{count}} 项工具", { count: counts.other }) });
  return { parts, failed };
}

const ToolGroup = memo(function ToolGroup({
  items,
  needsApproval,
  containsSearchTarget,
  agents,
  liveLineShown,
  children,
}: {
  items: readonly Item[];
  needsApproval: boolean;
  containsSearchTarget: boolean;
  agents?: AgentSummary[] | undefined;
  /** The live activity line carries the motion, so the group stays a static summary. */
  liveLineShown: boolean;
  children: ReactNode;
}) {
  useLanguage();
  const forceOpen = needsApproval || containsSearchTarget;
  const details = useLazyDetails(forceOpen);
  const mcpNames = useContext(McpPluginNamesContext);
  const searchQueries = useContext(SearchTextQueriesContext);
  const [forcedBy, setForcedBy] = useState(forceOpen);
  // An approval prompt or a chat-search hit must be visible, and the body has
  // to mount in the same render because search locates targets by DOM id.
  if (forceOpen !== forcedBy) {
    setForcedBy(forceOpen);
    if (forceOpen) details.show();
  }

  const summary = useMemo(() => summarizeToolGroup(items), [items, getLanguage()]);
  const active = liveLineShown
    ? undefined
    : [...items].reverse().find((item) => !item.inherited && item.status === "in_progress");
  const activeText = active?.toolCall ? activeToolText(active.toolCall, agents, mcpNames, needsApproval, searchQueries) : undefined;
  const label = activeText ?? summary.parts.map((part) => part.text).join(" · ");
  const failedLabel = !active && summary.failed > 0 ? t("{{failed}} 失败", { failed: summary.failed }) : undefined;

  return (
    <details
      className="tool-group"
      data-running={active ? "true" : undefined}
      open={details.open}
      onToggle={details.onToggle}
    >
      <summary>
        <span className="tool-group-lead" aria-hidden="true">
          {active ? <ToolGroupSpinnerIcon /> : <ToolGroupStackIcon />}
        </span>
        <span className="tool-group-label">{label}</span>
        {failedLabel && <span className="tool-group-fail">{failedLabel}</span>}
      </summary>
      {details.mounted && <div className="tool-group-list" data-scrollable={items.length > 8 ? "true" : undefined}>{children}</div>}
    </details>
  );
});

function activeToolText(
  toolCall: ToolCall,
  agents: AgentSummary[] | undefined,
  mcpNames: ReadonlyMap<string, string>,
  waitingApproval = false,
  searchQueries: ReadonlyMap<string, SearchTextQuery> = NO_SEARCH_TEXT_QUERIES,
): string {
  if (toolCall.toolName === "run_remote_shell" && (waitingApproval || toolCall.approvalStatus === "pending")) {
    return t("等待批准 · SSH 命令");
  }
  if (toolCall.toolName === "run_shell") {
    const args = parseObject(toolCall.argumentsJson);
    const intent = toolCall.displayIntent?.trim();
    return intent
      ? `${waitingApproval || toolCall.approvalStatus === "pending" ? t("等待批准") : t("运行中")} · ${intent}`
      : shellSummary("in_progress", shellCommand(toolCall, args));
  }
  return toolSummary(toolCall, "in_progress", agents, mcpNames, searchQueries);
}

function ToolGroupStackIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5zM2.5 8.5 8 11.5l5.5-3M2.5 11 8 14l5.5-3" />
    </svg>
  );
}

function ToolGroupSpinnerIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M8 2.5a5.5 5.5 0 1 0 5.5 5.5" />
    </svg>
  );
}

export function formatItemTime(timestampMs?: number): string {
  if (!timestampMs) return "";
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "";
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return t("{{month}}月{{day}}日 {{hours}}:{{minutes}}", { month, day, hours, minutes });
}

function CopyButton({ content, references }: { content: string; references?: readonly InputReference[] | undefined }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!content && !references?.length) return;
    try {
      if (references && references.length > 0) {
        await writeQueryToClipboard(content, references);
      } else {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(content);
        }
        clearQueryClipboardMirror();
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy text:", err);
    }
  };

  return (
    <Tooltip content={copied ? t("已复制") : t("复制内容")}>
      <button
        type="button"
        className="response-action-button feed-item-copy-btn"
        onClick={handleCopy}
        title={copied ? t("已复制") : t("复制内容")}
        aria-label={copied ? t("已复制") : t("复制内容")}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {copied ? (
            <polyline points="20 6 9 17 4 12" />
          ) : (
            <>
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </>
          )}
        </svg>
      </button>
    </Tooltip>
  );
}

export function ShellCopyButton({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!command) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy command:", err);
    }
  };

  return (
    <Tooltip content={copied ? t("已复制命令") : t("复制命令")}>
      <button
        type="button"
        className={`shell-copy-button${copied ? " is-copied" : ""}`}
        onClick={handleCopy}
        title={copied ? t("已复制命令") : t("复制命令")}
        aria-label={copied ? t("已复制命令") : t("复制命令")}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {copied ? (
            <polyline points="20 6 9 17 4 12" />
          ) : (
            <>
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </>
          )}
        </svg>
      </button>
    </Tooltip>
  );
}

const USER_MESSAGE_MAX_COLLAPSED_HEIGHT = 300;
const USER_MESSAGE_OVERFLOW_TOLERANCE = 30;

function UserMessage({
  item,
  run,
  canEdit,
  revisionSubmitting,
  onEditResend,
  isSearchTarget = false,
}: {
  item: Item;
  run: Run;
  canEdit: boolean;
  revisionSubmitting: boolean;
  onEditResend: EditResendHandler;
  isSearchTarget?: boolean | undefined;
}) {
  const formattedTime = formatItemTime(item.completedAt ?? item.createdAt);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.content ?? "");
  const [draftReferences, setDraftReferences] = useState(item.references ?? []);
  const [editPendingCaret, setEditPendingCaret] = useState<number | null>(null);
  const [editNotice, setEditNotice] = useState<string>();
  const [editPasting, setEditPasting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftReferencesRef = useRef(draftReferences);
  draftReferencesRef.current = draftReferences;
  const editPastingCountRef = useRef(0);
  const editSessionRef = useRef(0);
  const editApplyCountRef = useRef(0);
  const lastEditPasteCaretRef = useRef<number | null>(null);
  const editSelectionRef = useRef<{ start: number; end: number } | undefined>(undefined);

  useEffect(() => {
    if (isSearchTarget) {
      setExpanded(true);
    }
  }, [isSearchTarget]);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const checkOverflow = () => {
      const hasOverflow = el.scrollHeight > USER_MESSAGE_MAX_COLLAPSED_HEIGHT + USER_MESSAGE_OVERFLOW_TOLERANCE;
      setIsOverflowing(hasOverflow);
    };

    checkOverflow();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(checkOverflow);
      observer.observe(el);
      return () => observer.disconnect();
    }
  }, [item.content, item.references]);

  const handleToggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      contentRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      setExpanded(true);
    }
  };

  useEffect(() => {
    editSessionRef.current += 1;
    editPastingCountRef.current = 0;
    setEditPasting(false);
    lastEditPasteCaretRef.current = null;
    editSelectionRef.current = undefined;
    return () => {
      editSessionRef.current += 1;
    };
  }, [editing, item.id]);

  useEffect(() => {
    if (!editing) {
      setDraft(item.content ?? "");
      setDraftReferences(item.references ?? []);
      setEditPendingCaret(null);
      setEditNotice(undefined);
    }
  }, [editing, item.content, item.references]);

  useLayoutEffect(() => {
    if (editing && !draftReferences.some(isInlineReference) && editPendingCaret !== null && !revisionSubmitting) {
      const el = editTextareaRef.current;
      if (el) {
        el.focus();
        const pos = Math.max(0, Math.min(el.value.length, editPendingCaret));
        el.setSelectionRange(pos, pos);
      }
      setEditPendingCaret(null);
    }
  }, [editing, draftReferences, editPendingCaret, revisionSubmitting, draft]);

  async function submitEdit(): Promise<void> {
    const value = draft.trim();
    if ((!value && !draftReferences.length) || revisionSubmitting || editPasting) return;
    const accepted = await onEditResend(run, value, draftReferences.map((reference) => reference.id));
    if (accepted !== false) setEditing(false);
  }

  const activeReferences = (editing ? draftReferences : item.references) ?? [];
  const shelfReferences = activeReferences.filter(isShelfReference);
  const inlineReferences = activeReferences.filter(isInlineReference);
  const {
    activateReference: activateInlineReference,
    dialogs: inlineActivationDialogs,
  } = useReferenceActivation();
  const removeDraftReference = (id: string) => {
    lastEditPasteCaretRef.current = null;
    setDraft((previous) => {
      const next = removeInlineReferenceTokenById(previous, id);
      draftRef.current = next;
      return next;
    });
    setDraftReferences((previous) => {
      const next = previous.filter((reference) => reference.id !== id);
      draftReferencesRef.current = next;
      return next;
    });
  };
  const replaceDraftReference = (oldId: string, nextReference: InputReference) => {
    lastEditPasteCaretRef.current = null;
    setDraftReferences((previous) => {
      const idx = previous.findIndex((reference) => reference.id === oldId);
      const next = idx === -1
        ? [...previous.filter((reference) => reference.id !== nextReference.id), nextReference]
        : previous.reduce<InputReference[]>((acc, reference, i) => {
          if (i === idx) acc.push(nextReference);
          else if (reference.id !== nextReference.id) acc.push(reference);
          return acc;
        }, []);
      draftReferencesRef.current = next;
      return next;
    });
  };

  const applyEditMergedQuery = (
    text: string,
    refs: readonly InputReference[],
    degradedCount: number,
    range: { start: number; end: number },
  ) => {
    const merged = mergePastedQueryIntoDraft(
      { text: draftRef.current, references: draftReferencesRef.current },
      { text, references: refs },
      range,
    );
    draftRef.current = merged.draft.text;
    draftReferencesRef.current = merged.draft.references;
    editApplyCountRef.current += 1;
    lastEditPasteCaretRef.current = merged.caretOffset;
    setDraft(merged.draft.text);
    setDraftReferences(merged.draft.references);
    setEditPendingCaret(merged.caretOffset);
    const noticeText = formatDegradationNotice(degradedCount, merged.overflowDegradedCount);
    if (noticeText) setEditNotice(noticeText);
  };

  const handleEditPasteQuery = async (
    payload: QueryClipboardPayload,
    range: { start: number; end: number },
  ) => {
    setEditNotice(undefined);
    const editSession = editSessionRef.current;
    const baseDraftText = draftRef.current;
    const startApplyCount = editApplyCountRef.current;
    const exemptIds = new Set([
      ...(item.references ?? [])
        .filter((reference) => reference.kind === "agent")
        .map((reference) => reference.id),
      ...draftReferencesRef.current
        .filter((reference) => reference.status !== "selection" && reference.kind !== "history")
        .map((reference) => reference.id),
    ]);
    if (payload.references.every((reference) => exemptIds.has(reference.id))) {
      applyEditMergedQuery(payload.text, payload.references, 0, range);
      return;
    }
    editPastingCountRef.current += 1;
    setEditPasting(true);
    try {
      const resolved = await resolvePastedQueryReferences(payload, { exemptReferenceIds: exemptIds });
      if (!editingRef.current || editSession !== editSessionRef.current) return;
      let effectiveRange = range;
      if (editApplyCountRef.current !== startApplyCount && lastEditPasteCaretRef.current !== null) {
        effectiveRange = { start: lastEditPasteCaretRef.current, end: lastEditPasteCaretRef.current };
      } else if (draftRef.current !== baseDraftText) {
        effectiveRange = editSelectionRef.current ?? { start: draftRef.current.length, end: draftRef.current.length };
      }
      applyEditMergedQuery(resolved.text, resolved.references, resolved.degradedCount, effectiveRange);
    } finally {
      if (editSession === editSessionRef.current) {
        editPastingCountRef.current = Math.max(0, editPastingCountRef.current - 1);
        setEditPasting(editPastingCountRef.current > 0);
      }
    }
  };

  return (
    <div id={`item-${item.id}`} className="feed-item feed-item--user">
      {run.channelOrigin && <p className="feed-label">{t("{{value}}消息", { value: run.channelOrigin.channel === "feishu" ? t("飞书") : run.channelOrigin.channel === "wecom" ? t("企业微信") : t("钉钉") })}</p>}
      {run.automationOrigin && <p className="feed-label">{t("定时任务自动执行")}</p>}
      <div
        className="user-message-bubble"
        onCopy={(event) => {
          if (editing || !item.references?.length) return;
          const extracted = extractSelectedQueryFromBubble(
            event.currentTarget,
            item.content ?? "",
            item.references,
          );
          if (extracted) {
            void writeQueryToClipboard(extracted.text, extracted.references, event);
          }
        }}
      >
        {shelfReferences.length > 0 ? (
          <InputReferenceCards
            references={shelfReferences}
            variant={editing ? "composer" : "bubble"}
            placement="shelf"
            {...(editing ? { onRemove: removeDraftReference, onReplace: replaceDraftReference } : {})}
          />
        ) : null}
        {editing ? (
          <div className="user-message-editor">
            {editNotice && (
              <ToastContainer
                toasts={[{
                  id: `user-message-edit-notice-${editNotice}`,
                  message: editNotice,
                  type: "warning",
                  duration: 4000,
                }]}
                onDismiss={() => setEditNotice(undefined)}
              />
            )}
            {inlineReferences.length > 0 ? (
              <>
                <InlineRichEditor
                  autoFocus
                  value={draft}
                  inlineReferences={inlineReferences}
                  disabled={revisionSubmitting}
                  ariaLabel={t("编辑最近一次提问")}
                  pendingCaretOffset={editPendingCaret}
                  onPendingCaretConsumed={() => setEditPendingCaret(null)}
                  onSelectionChange={(range) => {
                    editSelectionRef.current = range;
                  }}
                  onChange={(nextValue) => {
                    lastEditPasteCaretRef.current = null;
                    draftRef.current = nextValue;
                    setDraft(nextValue);
                  }}
                  onRemoveReference={removeDraftReference}
                  onActivateReference={(reference) => void activateInlineReference(reference)}
                  onPasteQuery={(payload, range) => {
                    void handleEditPasteQuery(payload, range);
                    return true;
                  }}
                  onSubmit={() => void submitEdit()}
                  onEscape={() => setEditing(false)}
                />
                {inlineActivationDialogs}
              </>
            ) : (
              <textarea
                ref={editTextareaRef}
                autoFocus
                value={draft}
                disabled={revisionSubmitting}
                aria-label={t("编辑最近一次提问")}
                onSelect={(event) => {
                  editSelectionRef.current = {
                    start: event.currentTarget.selectionStart,
                    end: event.currentTarget.selectionEnd,
                  };
                }}
                onChange={(event) => {
                  lastEditPasteCaretRef.current = null;
                  draftRef.current = event.target.value;
                  editSelectionRef.current = {
                    start: event.target.selectionStart,
                    end: event.target.selectionEnd,
                  };
                  setDraft(event.target.value);
                }}
                onClick={(event) => {
                  editSelectionRef.current = {
                    start: event.currentTarget.selectionStart,
                    end: event.currentTarget.selectionEnd,
                  };
                }}
                onKeyUp={(event) => {
                  editSelectionRef.current = {
                    start: event.currentTarget.selectionStart,
                    end: event.currentTarget.selectionEnd,
                  };
                }}
                onPaste={(event) => {
                  const preferPlainText = consumeRecentShiftPaste();
                  const queryPayload = readQueryFromClipboardEvent(event, { preferPlainText });
                  if (queryPayload) {
                    event.preventDefault();
                    void handleEditPasteQuery(queryPayload, {
                      start: event.currentTarget.selectionStart,
                      end: event.currentTarget.selectionEnd,
                    });
                  }
                }}
                onKeyDown={(event) => {
                  markShiftPasteIfMatching(event);
                  if (event.key === "Escape") setEditing(false);
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void submitEdit();
                  }
                }}
              />
            )}
            <div className="user-message-editor-actions">
              <button type="button" disabled={revisionSubmitting} onClick={() => setEditing(false)}>{t("取消")}</button>
              <button
                type="button"
                className="user-message-editor-submit"
                disabled={revisionSubmitting || editPasting || (!draft.trim() && !draftReferences.length)}
                onClick={() => void submitEdit()}
              >
                {revisionSubmitting ? t("发送中…") : t("发送")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div
              ref={contentRef}
              className={`user-message-collapsible ${isOverflowing && !expanded ? "is-collapsed" : ""}`}
            >
              {inlineReferences.length > 0 ? (
                <InlineReferenceProse
                  content={item.content ?? ""}
                  references={inlineReferences}
                  variant="bubble"
                />
              ) : item.content ? (
                <p className="eidos-chat-prose">{item.content}</p>
              ) : null}
              {isOverflowing && !expanded && (
                <div className="user-message-fade-mask" aria-hidden="true" />
              )}
            </div>
            {isOverflowing && (
              <button
                type="button"
                className="user-message-expand-btn"
                aria-expanded={expanded}
                onClick={handleToggleExpand}
              >
                <span>{expanded ? t("收起") : t("显示更多")}</span>
                <ChevronDownIcon className={`user-message-expand-icon ${expanded ? "is-expanded" : ""}`} />
              </button>
            )}
          </>
        )}
      </div>
      {!editing && (
        <div className="feed-item-footer response-footer">
          <div className="response-actions-left">
            {(item.content || item.references?.length) && (
              <CopyButton content={item.content ?? ""} references={item.references} />
            )}
            {canEdit && (item.content || item.references?.length) && (
              <ActionButton
                label={t("编辑并重新发送")}
                disabled={revisionSubmitting}
                onClick={() => setEditing(true)}
              >
                <EditIcon />
              </ActionButton>
            )}
          </div>
          {formattedTime && <span className="feed-item-timestamp">{formattedTime}</span>}
        </div>
      )}
    </div>
  );
}

function AssistantMessage({
  item,
  run,
  modelName,
  workspaceRoot = "",
  feedback,
  feedbackPending,
  canRegenerate,
  allowFeedback = true,
  isFinal,
  showTurnResults,
  resultItems,
  showTextChanges,
  revisionSubmitting = false,
  onFeedback,
  onFork,
  checkpoint,
  rewindDisabled = false,
  onRewindCheckpoint,
  onAdoptReviewFinding,
  onAddReviewFindingComment,
  onRegenerate,
}: {
  item: Item;
  run: Run;
  modelName: string;
  workspaceRoot?: string | undefined;
  feedback: ResponseFeedbackValue | undefined;
  feedbackPending: boolean;
  canRegenerate: boolean;
  allowFeedback?: boolean | undefined;
  isFinal: boolean;
  showTurnResults: boolean;
  resultItems: Item[];
  showTextChanges: boolean;
  revisionSubmitting?: boolean | undefined;
  onFeedback: FeedbackHandler;
  onFork?: ((item: Item) => void) | undefined;
  checkpoint?: SessionCheckpoint | undefined;
  rewindDisabled?: boolean | undefined;
  onRewindCheckpoint?: ((checkpoint: SessionCheckpoint) => void) | undefined;
  onAdoptReviewFinding?: ((finding: StructuredReviewFinding) => void) | undefined;
  onAddReviewFindingComment?: ((finding: StructuredReviewFinding) => void) | undefined;
  onRegenerate: RegenerateHandler;
}) {
  const [confirmRegenerateOpen, setConfirmRegenerateOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const formattedTime = formatItemTime(item.completedAt ?? item.createdAt);
  const isStreaming = item.status === "in_progress";
  const reviewFindings = useMemo(
    () => (!isStreaming && item.status === "completed" && item.content
      ? parseStructuredReviewFindings(item.content)
      : []),
    [isStreaming, item.status, item.content],
  );

  const canFeedback = allowFeedback && item.status === "completed" && Boolean(item.content);

  useEffect(() => {
    if (!canRegenerate) {
      setConfirmRegenerateOpen(false);
    }
  }, [canRegenerate]);

  return (
    <article id={`item-${item.id}`} className="feed-item feed-item--assistant" ref={contentRef}>
      <AssistantAnnotationOverlay itemId={item.id} enabled={!isStreaming && item.status === "completed"}>
        <MarkdownContent className="eidos-chat-prose" content={item.content || ""} isStreaming={isStreaming} />
      </AssistantAnnotationOverlay>
      {reviewFindings.length > 0 && (onAdoptReviewFinding || onAddReviewFindingComment) && (
        <div className="review-findings-list" aria-label={t("结构化代码审阅发现")}>
          {reviewFindings.map((finding) => (
            <div className="review-finding-card" key={finding.id}>
              <div className="review-finding-meta">
                <span className={`review-finding-severity review-finding-severity--${finding.severity.toLowerCase()}`}>
                  {finding.severity}
                </span>
                <strong>{finding.title}</strong>
                <code>{`${finding.path}:${finding.line}`}</code>
              </div>
              <div className="review-finding-actions">
                {onAdoptReviewFinding && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    disabled={rewindDisabled}
                    onClick={() => onAdoptReviewFinding(finding)}
                  >
                    {t("一键采纳修复")}
                  </button>
                )}
                {onAddReviewFindingComment && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => onAddReviewFindingComment(finding)}
                  >
                    {t("加入评论")}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {!isStreaming && item.contentBytes !== undefined && item.contentHash && <ToolTextView
        sessionId={item.sessionId} toolCallId={item.id} field="content"
        sha256={item.contentHash} totalBytes={item.contentBytes} />}


      {(item.incomplete || item.status === "canceled") && <p role="status">{t("回答未完成")}</p>}
      {showTurnResults && <TurnResults run={run} items={resultItems} showTextChanges={showTextChanges} />}
      {isFinal && item.content && (
        <div className="feed-item-footer response-footer">
          <div className="response-actions-left">
            <CopyButton content={item.content} />
            {onFork && item.status === "completed" && !item.incomplete && (
              <ActionButton label={t("从这里分叉")} onClick={() => onFork(item)}>
                <ForkIcon />
              </ActionButton>
            )}
            {onRewindCheckpoint && checkpoint && !rewindDisabled && (
              <ActionButton label={t("回退工作区到此轮之前")} onClick={() => onRewindCheckpoint(checkpoint)}>
                <RewindCheckpointIcon />
              </ActionButton>
            )}
            {allowFeedback && (
              <>
                <ActionButton
                  label={feedback === "up" ? t("取消点赞") : t("点赞")}
                  active={feedback === "up"}
                  className="response-action-button--thumb-up"
                  disabled={!canFeedback || feedbackPending}
                  onClick={() => void onFeedback(item.id, feedback === "up" ? null : "up")}
                >
                  <ThumbUpIcon />
                </ActionButton>
                <ActionButton
                  label={feedback === "down" ? t("取消差评") : t("差评")}
                  active={feedback === "down"}
                  className="response-action-button--thumb-down"
                  disabled={!canFeedback || feedbackPending}
                  onClick={() => void onFeedback(item.id, feedback === "down" ? null : "down")}
                >
                  <ThumbDownIcon />
                </ActionButton>
              </>
            )}
            {canRegenerate && (
              <>
                <ActionButton
                  label={t("重新回答")}
                  className="response-action-button--regenerate"
                  disabled={revisionSubmitting}
                  onClick={() => setConfirmRegenerateOpen(true)}
                >
                  <RegenerateIcon />
                </ActionButton>
                {/* The feed masks its scroll edge, which would clip a modal rendered inside it. Static markup
                    (no document) has nothing to portal: the dialog renders only when open. */}
                {typeof document !== "undefined" && createPortal(<ConfirmDialog
                  open={confirmRegenerateOpen}
                  title={t("重新回答？")}
                  description={t("重新回答将放弃当前的回答并重新生成。确定要继续吗？")}
                  confirmLabel={t("重新回答")}
                  cancelLabel={t("取消")}
                  isDestructive={false}
                  busy={revisionSubmitting}
                  onConfirm={() => {
                    setConfirmRegenerateOpen(false);
                    void onRegenerate(run);
                  }}
                  onCancel={() => setConfirmRegenerateOpen(false)}
                />, document.body)}
              </>
            )}
            {!item.inherited && <MoreActionsDropdown
              session={run.sessionId}
              run={run.id}
              item={item.id}
              step={item.modelStepIndex ?? run.modelStepCount ?? 1}
              model={run.modelId}
              workspace={workspaceRoot}
            />}
          </div>
          <div className="response-meta">
            <Tooltip className="response-model-tooltip" content={t("本次回复模型：{{modelName}}", { modelName })}>
              <span className="response-model" title={t("本次回复模型：{{modelName}}", { modelName })}>{modelName}</span>
            </Tooltip>
            {formattedTime && <span className="feed-item-timestamp">{formattedTime}</span>}
          </div>
        </div>
      )}
    </article>
  );
}

function MoreHorizontalIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}

function MoreActionsDropdown({
  session,
  run,
  item,
  step,
  model,
  workspace,
}: {
  session: string;
  run: string;
  item: string;
  step: number;
  model: string;
  workspace: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopyRequestId = async () => {
    const payload = {
      session,
      run,
      item,
      step,
      model,
      workspace,
    };
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy request ID:", err);
    }
  };

  return (
    <DropdownMenu
      className="response-more-dropdown"
      trigger={<MoreHorizontalIcon />}
      title={copied ? t("已复制请求ID") : t("更多操作")}
      triggerAriaLabel={t("更多操作")}
      label={t("更多操作菜单")}
      items={[
        {
          key: "copy-request-id",
          label: copied ? t("已复制") : t("复制请求ID"),
          icon: copied ? <CheckmarkIcon /> : <CopyIcon />,
          onClick: () => {
            void handleCopyRequestId();
          },
        },
      ]}
    />
  );
}

function ActionButton({
  label,
  active = false,
  disabled = false,
  className = "",
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className={`response-action-button${active ? " response-action-button--active" : ""}${className ? ` ${className}` : ""}`}
        disabled={disabled}
        title={label}
        aria-label={label}
        aria-pressed={active || undefined}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

function ThumbUpIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 10v10H4a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2h3Z" />
      <path d="M7 20h9.2a2 2 0 0 0 1.9-1.4l2-6A2 2 0 0 0 18.2 10H14l.7-3.4A2.2 2.2 0 0 0 12.5 4L7 10Z" />
    </svg>
  );
}

function ThumbDownIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 14V4H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h3Z" />
      <path d="M7 4h9.2a2 2 0 0 1 1.9 1.4l2 6a2 2 0 0 1-1.9 2.6H14l.7 3.4a2.2 2.2 0 0 1-2.2 2.6L7 14Z" />
    </svg>
  );
}

function RegenerateIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11a8 8 0 0 0-14.9-4" />
      <path d="M4 4v4h4" />
      <path d="M4 13a8 8 0 0 0 14.9 4" />
      <path d="M20 20v-4h-4" />
    </svg>
  );
}

function EditIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4 11.5-11.5Z" />
    </svg>
  );
}

const ProcessItem = memo(function ProcessItem({
  item,
  run,
  approval,
  onOpenFile,
  onOpenHistoryMatch,
  agents,
  onOpenSubagent,
}: {
  item: Item;
  run: Run;
  approval: ApprovalRequest | undefined;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  onOpenHistoryMatch?: ((target: { sessionId: string; itemId?: string | undefined; query?: string | undefined }) => void) | undefined;
  agents?: AgentSummary[] | undefined;
  onOpenSubagent?: ((target?: { id?: string | undefined; taskName?: string | undefined }) => void) | undefined;
}) {
  useLanguage();
  if (item.kind === "user_message") {
    const steeringReferences = item.references ?? [];
    const steeringShelf = steeringReferences.filter(isShelfReference);
    const steeringInline = steeringReferences.filter(isInlineReference);
    return (
      <div id={`item-${item.id}`} className="process-steering" data-status={item.status}>
        <p className="feed-label">{t("引导对话")}</p>
        <div
          className="user-message-bubble"
          onCopy={(event) => {
            if (steeringReferences.length === 0) return;
            const extracted = extractSelectedQueryFromBubble(
              event.currentTarget,
              item.content ?? "",
              steeringReferences,
            );
            if (extracted) {
              void writeQueryToClipboard(extracted.text, extracted.references, event);
            }
          }}
        >
          {steeringShelf.length > 0 ? (
            <InputReferenceCards
              references={steeringShelf}
              variant="bubble"
              placement="shelf"
            />
          ) : null}
          {steeringInline.length > 0 ? (
            <InlineReferenceProse
              content={item.content ?? ""}
              references={steeringInline}
              variant="bubble"
            />
          ) : item.content ? (
            <MarkdownContent className="eidos-chat-prose" content={item.content} />
          ) : null}
        </div>
      </div>
    );
  }
  if (item.kind === "assistant_message") {
    if (!item.content) return null;
    return <div id={`item-${item.id}`} className="process-text"><MarkdownContent className="eidos-chat-prose" content={item.content} isStreaming={item.status === "in_progress"} />
      {item.status !== "in_progress" && item.contentBytes !== undefined && item.contentHash && <ToolTextView
        sessionId={item.sessionId} toolCallId={item.id} field="content" sha256={item.contentHash} totalBytes={item.contentBytes} />}
    </div>;
  }
  if (!item.toolCall) return null;

  if (["write_stdin", "control_shell"].includes(item.toolCall.toolName)) {
    return item.status === "failed" ? <p className="shell-error-summary">{t("命令跟进失败 · {{stringField}}", { stringField: stringField(parseObject(item.toolCall.resultJson), "code") || t("暂时无法读取命令状态") })}</p> : null;
  }

  const isFullAccess = run.approvalMode === "full_access";
  const badge = approvalInlineBadge(item.toolCall, run, approval);
  const autoApprovedAuditNote = !isFullAccess && isAutoApprovedToolCall(item.toolCall, run)
    ? formatAutoApprovedAuditNote(item.toolCall.approvalReview)
    : undefined;

  const toolItem = item.toolCall.toolName === "run_shell"
    ? (
      <ShellItem
        item={item}
        toolCall={item.toolCall}
        waitingApproval={Boolean(approval)}
        approvalBadge={badge}
        autoApprovedAuditNote={autoApprovedAuditNote}
      />
    )
    : (
      <ToolItem
        item={item}
        toolCall={item.toolCall}
        approvalBadge={badge}
        onOpenFile={onOpenFile}
        onOpenHistoryMatch={onOpenHistoryMatch}
        agents={agents}
        onOpenSubagent={onOpenSubagent}
      />
    );

  if (!approval && item.toolCall.approvalDecision === "reject" && !isFullAccess) {
    return <ApprovalOutcomeItem toolCall={item.toolCall} run={run} toolItem={toolItem} />;
  }

  return toolItem;
});

interface ApprovalInlineBadgeData {
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
  title?: string | undefined;
}

const INCOMPLETE_AUTO_REVIEW_REASON_CODES = new Set([
  "auto_review_failed",
  "auto_review_timeout",
  "auto_review_unavailable",
  "auto_review_input_too_large",
  "auto_review_interrupted",
  "auto_review_unresolved",
]);

const MODEL_APPROVAL_GUIDANCE_PATTERNS = [
  /\s*You may retry the same action, or use an approach that needs no approval\.\s*$/i,
  /\s*Split the action into smaller steps\.\s*$/i,
  /\s*Supply the missing evidence in the justification or narrow the action, then retry\.(?:\s*If the review still cannot decide, the user will be asked\.)?\s*$/i,
  /\s*Do not retry the same action or circumvent this refusal\.(?:\s*Choose a materially safer alternative or explain the blocker\.)?\s*$/i,
  /\s*Do not repeat the same rejected action[\s\S]*$/i,
  /\s*Ask the user before trying again\.\s*$/i,
  /^User rejected this approval\.\s*Do not repeat this rejected request;\s*choose a different action or explain what remains blocked\.\s*$/i,
  /\s*Do not repeat this rejected request;\s*choose a different action or explain what remains blocked\.\s*$/i,
];

function autoReviewStageText(review: LiveApprovalReview | undefined): string {
  if (!review) return t("正在自动审批…");
  switch (review.stage) {
    case "preparing":
      return t("自动审批中 · 准备审查上下文");
    case "evaluating":
      return review.actionTitle
        ? t("自动审批中 · 评估「{{actionTitle}}」", { actionTitle: review.actionTitle })
        : t("自动审批中 · 评估操作风险");
    case "retrying":
      return t("自动审批中 · 重试安全评估");
    case "deciding":
      return t("自动审批中 · 生成审批结论");
  }
}

function cleanApprovalRationale(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  for (const pattern of MODEL_APPROVAL_GUIDANCE_PATTERNS) {
    text = text.replace(pattern, "").trim();
  }
  return text || undefined;
}

function isAutoApprovedToolCall(toolCall: ToolCall, run: Run): boolean {
  if (toolCall.approvalDecision !== "approve") return false;
  if (toolCall.approvalReview) {
    return toolCall.approvalReview.source === "model";
  }
  return run.approvalMode === "auto_review";
}

function formatAutoApprovedAuditNote(review: ToolApprovalReview | undefined): string {
  if (review?.durationMs !== undefined && review.durationMs > 0) {
    const duration = review.durationMs >= 1000
      ? `${(review.durationMs / 1000).toFixed(1)}s`
      : `${review.durationMs}ms`;
    return t("自动审批通过 · {{duration}}", { duration });
  }
  return t("自动审批通过");
}

function approvalInlineBadge(
  toolCall: ToolCall,
  run: Run,
  approval: ApprovalRequest | undefined,
): ApprovalInlineBadgeData | undefined {
  if (run.approvalMode === "full_access") return undefined;
  if (approval) {
    return {
      label: approval.requiresHumanConfirmation ? t("待确认") : t("待批准"),
      tone: "warning",
      title: approval.summary,
    };
  }
  if (toolCall.approvalDecision === "approve") {
    if (toolCall.toolName === "request_permissions") return undefined;
    if (isAutoApprovedToolCall(toolCall, run)) return undefined;
    const label = toolCall.approvalReview?.reasonCode === "manual_dangerous_approved"
      ? t("✓ 已确认")
      : t("✓ 已批准");
    return { label, tone: "success" };
  }
  return undefined;
}

function ApprovalOutcomeItem({
  toolCall,
  run,
  toolItem,
}: {
  toolCall: ToolCall;
  run: Run;
  toolItem: ReactNode;
}) {
  const review = toolCall.approvalReview;
  const reasonCode = review?.reasonCode ?? "";
  const isIncomplete = INCOMPLETE_AUTO_REVIEW_REASON_CODES.has(reasonCode);
  const isAutoReview = review
    ? (review.source === "model" || reasonCode.startsWith("auto_review_"))
    : run.approvalMode === "auto_review";
  const tone = isIncomplete ? "warning" : "rejected";
  const title = isIncomplete
    ? t("自动审批未完成")
    : isAutoReview
      ? t("自动审批未通过")
      : t("已拒绝审批");
  const rationale = cleanApprovalRationale(review?.rationale)
    ?? cleanApprovalRationale(toolCall.approvalFeedback);

  return (
    <div className={`approval-outcome approval-outcome--${tone}`}>
      <div className="approval-outcome-head">
        <span className="approval-outcome-icon" aria-hidden="true">
          {tone === "warning" ? (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          ) : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <line x1="9.5" y1="9.5" x2="14.5" y2="14.5" />
              <line x1="14.5" y1="9.5" x2="9.5" y2="14.5" />
            </svg>
          )}
        </span>
        <span className="approval-outcome-title">{title}</span>
      </div>
      <div className="approval-outcome-rail">
        {rationale && <p className="approval-outcome-reason">{rationale}</p>}
        {toolItem}
      </div>
    </div>
  );
}


export interface ShellOutputSegment {
  source: "stream" | "stdout" | "stderr";
  content: string;
}

/**
 * Choose the one output representation that the feed should render.
 *
 * New Shell items receive ordered, cumulative deltas in Item.content. The
 * final result still carries separate stdout/stderr fields for compatibility,
 * but rendering both after a stream would duplicate the output and lose its
 * receive order. Empty and missing content are treated as legacy records, so
 * their final streams remain visible.
 */
export function shellOutputSegments(
  accumulatedContent: string | undefined,
  stdout: string,
  stderr: string,
): ShellOutputSegment[] {
  if (accumulatedContent) {
    const content = stripAnsi(accumulatedContent);
    return content ? [{ source: "stream", content }] : [];
  }

  return [
    { source: "stdout" as const, content: stripAnsi(stdout) },
    { source: "stderr" as const, content: stripAnsi(stderr) },
  ].filter((segment) => Boolean(segment.content));
}

const SHELL_HIGHLIGHT_CACHE_LIMIT = 200;
const shellCommandHighlightCache = new Map<string, string>();

function extractShikiCodeInnerHtml(renderedHtml: string): string | undefined {
  const match = /<code[^>]*>([\s\S]*?)<\/code>/i.exec(renderedHtml);
  return match?.[1];
}

function cacheShellCommandHighlight(command: string, html: string): void {
  if (shellCommandHighlightCache.has(command)) {
    shellCommandHighlightCache.delete(command);
  } else if (shellCommandHighlightCache.size >= SHELL_HIGHLIGHT_CACHE_LIMIT) {
    const oldestKey = shellCommandHighlightCache.keys().next().value;
    if (oldestKey !== undefined) {
      shellCommandHighlightCache.delete(oldestKey);
    }
  }
  shellCommandHighlightCache.set(command, html);
}

function useShellCommandHighlight(command: string, enabled: boolean): string | undefined {
  const [highlightedHtml, setHighlightedHtml] = useState<string | undefined>(() =>
    command ? shellCommandHighlightCache.get(command) : undefined,
  );

  useEffect(() => {
    if (!enabled || !command) {
      setHighlightedHtml(undefined);
      return;
    }
    const cached = shellCommandHighlightCache.get(command);
    if (cached !== undefined) {
      setHighlightedHtml(cached);
      return;
    }
    let active = true;
    void import("shiki")
      .then(async ({ codeToHtml }) => {
        try {
          const rendered = await codeToHtml(command, {
            lang: "bash",
            themes: { light: "github-light-default", dark: "github-dark-default" },
          });
          const inner = extractShikiCodeInnerHtml(rendered);
          if (inner !== undefined) {
            cacheShellCommandHighlight(command, inner);
            if (active) setHighlightedHtml(inner);
          }
        } catch {
          // Keep plain-text command fallback if highlighting fails.
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [command, enabled]);

  return command ? (shellCommandHighlightCache.get(command) ?? highlightedHtml) : undefined;
}

/** A foreground Shell command offers 转入后台 after running this long. */
export const SHELL_MOVE_OFFER_DELAY_MS = 10_000;

/**
 * True once `active` has held for `delayMs`, counted from `since` or, without
 * it, from when this row first saw the state.
 */
function useShownAfter(active: boolean, since: number | undefined, delayMs: number): boolean {
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (!active) {
      setDue(false);
      return undefined;
    }
    const remaining = (since ?? Date.now()) + delayMs - Date.now();
    if (remaining <= 0) {
      setDue(true);
      return undefined;
    }
    setDue(false);
    const timer = window.setTimeout(() => setDue(true), remaining);
    return () => window.clearTimeout(timer);
  }, [active, since, delayMs]);
  return active && due;
}

const ShellItem = memo(function ShellItem({
  item,
  toolCall,
  waitingApproval,
  approvalBadge,
  autoApprovedAuditNote,
}: {
  item: Item;
  toolCall: ToolCall;
  waitingApproval: boolean;
  approvalBadge?: ApprovalInlineBadgeData | undefined;
  autoApprovedAuditNote?: string | undefined;
}) {
  useLanguage();
  const args = useMemo(() => parseObject(toolCall.argumentsJson), [toolCall.argumentsJson]);
  const result = useMemo(() => parseObject(toolCall.resultJson), [toolCall.resultJson]);
  const data = objectField(result, "data");
  const running = !item.inherited && (item.status === "in_progress" || stringField(data, "executionStatus") === "running");
  const background = Boolean(stringField(data, "background"));
  const openBackgroundTask = useBackgroundTaskOpener();
  const moveToBackground = useShellBackgroundMover();
  const [moving, setMoving] = useState(false);
  // The Run is still waiting for this command in the foreground.
  // A terminal session usually waits for input, so it is not offered.
  const foregroundWait = !item.inherited && item.status === "in_progress" && toolCall.status === "running"
    && !toolCall.resultJson && !waitingApproval && toolCall.approvalStatus !== "pending" && args.tty !== true;
  // Most commands finish within seconds; offer the move only once a command
  // has run long enough to be worth leaving. Time spent in approval does not
  // count, so an approved command starts its clock when it starts running.
  const moveOffered = useShownAfter(
    foregroundWait,
    toolCall.approvalStatus || toolCall.approvalDecision ? undefined : toolCall.startedAt,
    SHELL_MOVE_OFFER_DELAY_MS,
  );
  const command = shellCommand(toolCall, args);
  const intent = toolCall.displayIntent?.trim();
  const stdout = stringField(data, "stdout");
  const stderr = stringField(data, "stderr");
  const exitCode = numberField(data, "exitCode");
  const code = stringField(result, "code");
  const summary = stringField(result, "summary");
  const gateRejected = isReconciliationGate(result);
  const reconciliationRequired = result.reconciliationRequired === true;
  const truncated = booleanField(data, "truncated");
  const truncationReason = stringField(data, "truncationReason");
  // The bounded live preview stops before the retained output tail. Prefer
  // final evidence once that preview cannot contain the complete output.
  const useRetainedOutput = !running && numberField(data, "outputRevision") !== undefined
    && (truncated || (numberField(data, "originalBytes") ?? 0) > 256 * 1024);
  const outputSourceContent = useRetainedOutput ? undefined : item.content;
  const outputSegments = useMemo(
    () => shellOutputSegments(outputSourceContent, stdout, stderr),
    [outputSourceContent, stdout, stderr],
  );
  const hasOutput = outputSegments.length > 0;
  const pendingVerification = reconciliationRequired && !gateRejected;
  const failed = result.outcome === "error"
    || item.status === "failed"
    || (exitCode !== undefined && exitCode !== 0);
  const success = !gateRejected
    && !running
    && item.status === "completed"
    && result.outcome !== "error"
    && !pendingVerification
    && (exitCode === undefined || exitCode === 0);
  const statusTone = running
    ? "neutral"
    : pendingVerification
      ? "warning"
      : success
        ? "success"
        : "error";
  const statusText = running
    ? t("运行中")
    : gateRejected
      ? t("未执行")
      : pendingVerification
        ? t("结果未知")
        : success
          ? t("✓ 成功")
          : failed
            ? t("失败")
            : statusLabel(item.status);
  const details = useLazyDetails(false);
  const highlightedCommandHtml = useShellCommandHighlight(command, details.mounted);
  const intentStatus = waitingApproval || toolCall.approvalStatus === "pending"
    ? t("等待批准")
    : item.status === "declined" || item.status === "canceled"
      ? statusLabel(item.status)
      : success ? t("已完成") : statusText;

  const isExitNonzero = code === "shell_exit_nonzero" || code === "nonzero_exit";
  const showErrorCode = !running
    && !gateRejected
    && !pendingVerification
    && !success
    && Boolean(code)
    && !isExitNonzero;
  const showErrorSummary = !running
    && !success
    && !pendingVerification
    && Boolean(summary)
    && !isExitNonzero
    && !summary?.startsWith("Command did not succeed");
  const showExitCode = !running
    && !gateRejected
    && !pendingVerification
    && failed
    && !success
    && exitCode !== undefined
    && exitCode !== null
    && exitCode !== 0;

  return (
    <details className="tool-item tool-item--shell" open={details.open} onToggle={details.onToggle}>
      <summary>
        <span className="tool-icon tool-icon--terminal" aria-hidden="true">
          <ShellIcon />
        </span>
        <span>{intent ? `${intentStatus} · ${intent}` : shellSummary(running ? "in_progress" : item.status, command)}</span>
        {approvalBadge && (
          <span
            className={`approval-inline-badge approval-inline-badge--${approvalBadge.tone}`}
            title={approvalBadge.title}
          >
            {approvalBadge.label}
          </span>
        )}
        {background && openBackgroundTask && (
          <button
            type="button"
            className="feed-background-tag"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openBackgroundTask(toolCall.id);
            }}
          >
            {t("后台")}
          </button>
        )}
        {moveOffered && moveToBackground && (
          <button
            type="button"
            className="feed-background-tag"
            disabled={moving}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setMoving(true);
              void moveToBackground(item.runId, toolCall.id).finally(() => setMoving(false));
            }}
          >
            {t("转入后台")}
          </button>
        )}
      </summary>
      {details.mounted && <div className="shell-result">
        <div className="shell-command-zone">
          {command && <ShellCopyButton command={command} />}
          <pre className="shell-command">
            <span className="shell-command-prompt" aria-hidden="true">$ </span>
            {highlightedCommandHtml !== undefined ? (
              <code className="shell-command-code" dangerouslySetInnerHTML={{ __html: highlightedCommandHtml }} />
            ) : (
              <code className="shell-command-code">{command}</code>
            )}
          </pre>
        </div>
        {outputSegments.map((segment, index) => (
          <pre
            className={`shell-output${segment.source === "stderr" ? " shell-output--error" : ""}`}
            key={`${segment.source}-${index}`}
          >
            {segment.content}
          </pre>
        ))}
        {gateRejected && <p className="shell-error-code">{t("未执行：与尚未确认的操作冲突")}</p>}
        {showErrorCode && <p className="shell-error-code">{t("失败 · {{code}}", { code })}</p>}
        {showErrorSummary && <p className="shell-error-summary">{summary}</p>}
        {truncated && (
          <p className="shell-diagnostic">
            {t("输出已截断{{value}}", { value: truncationReason ? ` · ${truncationReason}` : "" })}
          </p>
        )}
        {reconciliationRequired && !gateRejected && (
          <p className="shell-diagnostic shell-diagnostic--warning">{t("执行结果尚未确认")}</p>
        )}
        {!hasOutput && running && <p className="shell-empty">{t("尚未输出")}</p>}
        {!hasOutput && !running && !pendingVerification && (success || (!showErrorCode && !showErrorSummary)) && <p className="shell-empty">{t("无输出")}</p>}
        <p className={`shell-status shell-status--${statusTone}`}>
          {autoApprovedAuditNote && (
            <span className="shell-status-audit">{autoApprovedAuditNote}</span>
          )}
          {showExitCode && (
            <span className="shell-exit-code-pill">
              {t("退出码 {{exitCode}}", { exitCode })}
            </span>
          )}
          <span>{statusText}</span>
        </p>
      </div>}
    </details>
  );
});

function PlanResponseItem({
  item,
  onOpenPlan,
}: {
  item: Item;
  onOpenPlan?: (() => void) | undefined;
}) {
  const toolCall = item.toolCall;
  if (!toolCall) return null;
  const args = parseObject(toolCall.argumentsJson);
  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const planTitle = stringField(args, "title") || stringField(dataObj, "title") || t("计划");

  if (item.status === "in_progress") {
    return (
      <div className="feed-item feed-item--assistant feed-item--plan">
        <div className="tool-item tool-item--plan-running">
          <span className="tool-icon tool-icon--plan" aria-hidden="true">
            <LightbulbIcon />
          </span>
          <span>{t("正在制定计划…")}</span>
        </div>
      </div>
    );
  }

  if (item.status !== "completed" || toolCall.status !== "completed" || resultObj.outcome !== "success") {
    return <ToolItem item={item} toolCall={toolCall} />;
  }

  return (
    <div className="feed-item feed-item--assistant feed-item--plan">
      <div
        className="tool-item tool-item--plan-card"
        role="button"
        tabIndex={0}
        onClick={() => onOpenPlan?.()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenPlan?.();
          }
        }}
      >
        <span className="tool-icon tool-icon--plan" aria-hidden="true">
          <LightbulbIcon />
        </span>
        <span className="tool-plan-title">{planTitle}</span>
        <span className="tool-plan-action">{t("查看计划 →")}</span>
      </div>
    </div>
  );
}

function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMime(mime: string): string {
  if (!mime) return "";
  if (mime === "image/jpeg") return "JPEG";
  if (mime === "image/png") return "PNG";
  if (mime === "image/webp") return "WebP";
  if (mime === "image/gif") return "GIF";
  if (mime === "image/svg+xml") return "SVG";
  return mime.replace(/^image\//i, "").toUpperCase();
}

/** What a view_image call says about its image, read from its arguments and result. */
function viewImageFacts(toolCall: ToolCall, executionRoot: string | undefined) {
  const args = parseObject(toolCall.argumentsJson);
  const result = parseObject(toolCall.resultJson);
  const data = objectField(result, "data");
  const rawPath = stringField(args, "path") || stringField(data, "path");
  const displayName = rawPath ? pathBasename(rawPath) : t("图像");
  const meta = [formatMime(stringField(data, "mime")), formatFileSize(numberField(data, "size"))].filter(Boolean).join(" · ");
  const absolutePath = stringField(data, "path")
    || (executionRoot && rawPath && !isAbsoluteFilesystemPath(rawPath)
      ? joinWorkspacePath(executionRoot, rawPath)
      : rawPath);
  return {
    rawPath,
    displayName,
    tooltip: [absolutePath, meta].filter(Boolean).join(" · ") || t("预览 {{displayName}}", { displayName }),
    /** The image saved with the result; absent on results recorded before attachments existed. */
    savedIndex: toolAttachments(result)[0]?.index,
    /** Path inside the current Workspace, for results without a saved image. */
    workspacePath: executionRoot && rawPath ? artifactPath(rawPath, executionRoot, undefined, true) : undefined,
  };
}

type ViewImageFacts = ReturnType<typeof viewImageFacts>;

/**
 * A view_image preview shows the image saved with the result, so it survives
 * the file being deleted or living outside the Workspace. Results without a
 * saved image fall back to the current Workspace file. `enabled` false holds
 * no preview grant.
 */
function useViewImagePreview(item: Item, toolCall: ToolCall, facts: ViewImageFacts, enabled: boolean) {
  const fromFile = facts.savedIndex === undefined;
  const saved = useToolContentPreview(item.sessionId, toolCall.id, enabled ? facts.savedIndex : undefined);
  const file = usePreviewUrl(enabled && fromFile ? facts.workspacePath : undefined);
  const [brokenUrl, setBrokenUrl] = useState<string>();
  const url = fromFile ? file.url : saved.url;
  const broken = url !== undefined && url === brokenUrl;
  return {
    url: broken ? undefined : url,
    unavailable: broken || (fromFile ? Boolean(file.error) || !facts.workspacePath : saved.error),
    markBroken: () => setBrokenUrl(url),
  };
}

function ViewImageViewer({
  item,
  toolCall,
  onOpenFile,
  isError,
  errorSummary,
}: {
  item: Item;
  toolCall: ToolCall;
  onOpenFile?: ((path: string) => void) | undefined;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  const actions = useArtifacts();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const facts = viewImageFacts(toolCall, actions?.executionRoot);
  const preview = useViewImagePreview(item, toolCall, facts, !isError);
  const { rawPath, displayName, tooltip } = facts;

  if (isError) {
    return (
      <div className="tool-image-error">
        {errorSummary && <p className="tool-summary--error">{errorSummary}</p>}
        {rawPath && (
          <div className="tool-file-entry">
            {onOpenFile ? (
              <button
                type="button"
                className="tool-file-link"
                title={t("打开当前文件：{{rawPath}}", { rawPath })}
                onClick={() => onOpenFile(rawPath)}
              >
                {rawPath}
              </button>
            ) : (
              <span className="tool-file-link" title={rawPath}>{rawPath}</span>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="tool-image-container" title={tooltip}>
      <div className="tool-image-preview-card">
        {preview.url ? (
          <button
            type="button"
            className="tool-image-thumbnail-btn"
            onClick={() => setLightboxOpen(true)}
            title={tooltip}
            aria-label={t("预览 {{displayName}}", { displayName })}
          >
            <img src={preview.url} alt={displayName} loading="lazy" onError={preview.markBroken} />
          </button>
        ) : preview.unavailable ? (
          <p className="tool-image-empty" role="status">{t("暂无预览")}</p>
        ) : (
          <div className="tool-image-loading">
            <span>{t("正在加载图像…")}</span>
          </div>
        )}
      </div>

      {lightboxOpen && (
        <ImageLightbox
          images={[{ name: displayName, url: preview.url, status: t("暂无预览") }]}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Presentation-only: adjacent view_image calls share one thumbnail strip, and
 * the enlarged preview steps through the images of this group.
 */
const ViewImageGroup = memo(function ViewImageGroup({ items, liveLineShown }: {
  items: readonly Item[];
  /** The live activity line carries the motion, so the header stays static. */
  liveLineShown: boolean;
}) {
  useLanguage();
  const actions = useArtifacts();
  const details = useLazyDetails(false);
  const [openId, setOpenId] = useState<string>();
  const [previews, setPreviews] = useState<Readonly<Record<string, { url: string | undefined; unavailable: boolean }>>>({});
  const reportPreview = useCallback((id: string, url: string | undefined, unavailable: boolean) => {
    setPreviews((current) => {
      const known = current[id] ?? { url: undefined, unavailable: false };
      return known.url === url && known.unavailable === unavailable ? current : { ...current, [id]: { url, unavailable } };
    });
  }, []);

  const executionRoot = actions?.executionRoot;
  const entries = useMemo(() => items.map((item) => {
    const toolCall = item.toolCall!;
    return {
      item,
      toolCall,
      failed: toolCallFailed(item, toolCall, parseObject(toolCall.resultJson)),
      facts: viewImageFacts(toolCall, executionRoot),
    };
  }), [items, executionRoot, getLanguage()]);
  // Failed calls have no image, so the enlarged preview steps past them.
  const viewable = entries.filter((entry) => !entry.failed);
  const failedCount = entries.length - viewable.length;
  const running = entries.some(({ item }) => !item.inherited && item.status === "in_progress");
  const active = running && !liveLineShown;
  const label = running
    ? t("正在查看 {{count}} 张图像", { count: entries.length })
    : viewable.length > 0 ? t("已查看 {{count}} 张图像", { count: viewable.length }) : t("未能查看图像");
  const openIndex = openId === undefined ? -1 : viewable.findIndex(({ item }) => item.id === openId);
  const slides: LightboxImage[] = openIndex < 0 ? [] : viewable.map(({ item, facts }) => {
    const preview = previews[item.id];
    return { name: facts.displayName, url: preview?.url, status: preview?.unavailable ? t("暂无预览") : t("正在加载图像…") };
  });

  return (
    <>
      <details
        className="tool-group tool-image-group"
        data-running={active ? "true" : undefined}
        open={details.open}
        onToggle={details.onToggle}
      >
        <summary>
          <span className="tool-group-lead" aria-hidden="true">
            {active ? <ToolGroupSpinnerIcon /> : <ImageIcon />}
          </span>
          <span className="tool-group-label">{label}</span>
          {!running && failedCount > 0 && <span className="tool-group-fail">{t("{{count}} 失败", { count: failedCount })}</span>}
        </summary>
        {details.mounted && (
          <div className="tool-image-strip">
            {entries.map(({ item, toolCall, failed, facts }) => {
              const position = viewable.findIndex((entry) => entry.item.id === item.id);
              return (
                <ViewImageTile
                  key={item.id}
                  item={item}
                  toolCall={toolCall}
                  facts={facts}
                  failed={failed}
                  // The open image and its neighbours load even when scrolled out of the strip.
                  eager={openIndex >= 0 && position >= 0 && Math.abs(position - openIndex) <= 1}
                  onOpen={setOpenId}
                  onPreview={reportPreview}
                />
              );
            })}
          </div>
        )}
      </details>
      {openIndex >= 0 && (
        <ImageLightbox
          images={slides}
          index={openIndex}
          onIndexChange={(next) => setOpenId(viewable[next]?.item.id)}
          onClose={() => setOpenId(undefined)}
        />
      )}
    </>
  );
});

function ViewImageTile({ item, toolCall, facts, failed, eager, onOpen, onPreview }: {
  item: Item;
  toolCall: ToolCall;
  facts: ViewImageFacts;
  failed: boolean;
  eager: boolean;
  onOpen(itemId: string): void;
  onPreview(itemId: string, url: string | undefined, unavailable: boolean): void;
}) {
  // Preview grants are bounded in Main, so a tile holds one only while it is near the viewport.
  const [ref, near] = useNearViewport<HTMLDivElement>();
  const pending = item.status === "in_progress";
  const preview = useViewImagePreview(item, toolCall, facts, !failed && !pending && (near || eager));
  const { displayName } = facts;
  useEffect(() => {
    onPreview(item.id, preview.url, preview.unavailable);
  }, [item.id, onPreview, preview.url, preview.unavailable]);

  let state: "ready" | "failed" | "empty" | "loading";
  let body: ReactNode;
  if (failed) {
    const reason = safeToolSummary(toolCall.resultJson, item.status);
    state = "failed";
    body = (
      <span className="tool-image-tile__note" role="img" aria-label={t("{{displayName}} 查看失败", { displayName })} title={[displayName, reason].filter(Boolean).join(" · ")}>
        <ImageIcon />
        <span>{t("失败")}</span>
      </span>
    );
  } else if (preview.url) {
    state = "ready";
    body = (
      <button type="button" className="tool-image-tile__open" title={facts.tooltip} aria-label={t("预览 {{displayName}}", { displayName })} onClick={() => onOpen(item.id)}>
        <img src={preview.url} alt={displayName} loading="lazy" decoding="async" onError={preview.markBroken} />
      </button>
    );
  } else if (preview.unavailable) {
    state = "empty";
    body = (
      <span className="tool-image-tile__note" role="img" aria-label={t("{{displayName}} 暂无预览", { displayName })} title={facts.tooltip}>
        <ImageIcon />
        <span>{t("暂无预览")}</span>
      </span>
    );
  } else {
    state = "loading";
    body = <span className="tool-image-tile__note" role="status" aria-label={t("正在加载 {{displayName}}", { displayName })} title={facts.tooltip} />;
  }
  return <div ref={ref} className="tool-image-tile" data-state={state}>{body}</div>;
}

function WebSearchResultsViewer({
  toolCall,
  item,
  isError,
  errorSummary,
}: {
  toolCall: ToolCall;
  item: Item;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  const actions = useArtifacts();
  if (isError) {
    return <p className="tool-summary--error">{errorSummary || t("搜索失败")}</p>;
  }
  if (item.status === "in_progress") {
    return <p className="tool-web-search-empty">{t("正在搜索中…")}</p>;
  }

  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const rawResults = Array.isArray(dataObj.results)
    ? dataObj.results
    : Array.isArray(resultObj.results)
    ? resultObj.results
    : [];
  const results = rawResults.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object");

  if (results.length === 0) {
    return <p className="tool-web-search-empty">{t("未找到相关网页结果")}</p>;
  }

  return (
    <div className="tool-web-search-results" role="list">
      {results.map((hit, index) => {
        const excerpt = stringField(hit, "excerpt") || stringField(hit, "snippet") || stringField(hit, "title") || stringField(hit, "url");
        const url = stringField(hit, "url");
        const fullText = excerpt || stringField(hit, "title");
        const canOpen = Boolean(url && actions?.openBrowser);

        return (
          <div
            key={index}
            className={`tool-web-search-item${canOpen ? " tool-web-search-item--clickable" : ""}`}
            role="listitem"
            title={fullText}
            onClick={canOpen ? () => actions?.openBrowser?.(url) : undefined}
          >
            <span className="tool-web-search-bullet" aria-hidden="true">•</span>
            <span className="tool-web-search-excerpt">{excerpt}</span>
          </div>
        );
      })}
    </div>
  );
}

function ToolSearchResultsViewer({
  toolCall,
  item,
  isError,
  errorSummary,
}: {
  toolCall: ToolCall;
  item: Item;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  if (isError) {
    return <p className="tool-summary--error">{errorSummary || t("搜索失败")}</p>;
  }
  if (item.status === "in_progress") {
    return <p className="tool-search-empty">{t("正在搜索工具…")}</p>;
  }

  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const rawHits = Array.isArray(dataObj.hits)
    ? dataObj.hits
    : Array.isArray(resultObj.hits)
    ? resultObj.hits
    : [];
  const hits = rawHits.filter((h): h is Record<string, unknown> => Boolean(h) && typeof h === "object");

  if (hits.length === 0) {
    return <p className="tool-search-empty">{t("未搜索到相关工具")}</p>;
  }

  return (
    <div className="tool-search-results" role="list">
      {hits.map((hit, index) => {
        const name = stringField(hit, "name");
        const description = stringField(hit, "description");
        return (
          <div
            key={index}
            className="tool-search-item"
            role="listitem"
            title={description || name}
          >
            <span className="tool-search-bullet" aria-hidden="true">•</span>
            <span className="tool-search-name">{name}</span>
            {description && <span className="tool-search-desc">{description}</span>}
          </div>
        );
      })}
    </div>
  );
}

const LIST_FILES_PREVIEW_LIMIT = 5;
const SEARCH_TEXT_PREVIEW_LIMIT = 30;
const SEARCH_TEXT_HITS_PER_FILE = 5;

function canOpenWorkspaceFilePath(entryPath: string, actions: ArtifactActions | undefined): boolean {
  if (!entryPath || entryPath.endsWith("/")) return false;
  if (!actions?.executionRoot) return true;
  if (artifactPath(entryPath, actions.executionRoot, undefined, true)) return true;
  return Boolean(actions.roots?.some((root) => Boolean(artifactPath(entryPath, root.path, undefined, true))));
}

function formatLineRange(startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined) return "";
  if (endLine !== undefined && endLine > startLine) {
    return t("第 {{startLine}}–{{endLine}} 行", { startLine, endLine });
  }
  return t("第 {{startLine}} 行", { startLine });
}

function ListFilesResultsViewer({
  toolCall,
  item,
  onOpenFile,
  isError,
  errorSummary,
}: {
  toolCall: ToolCall;
  item: Item;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  const actions = useArtifacts();
  const [expanded, setExpanded] = useState(false);
  if (isError) {
    return <p className="tool-summary--error">{errorSummary || t("列出文件失败")}</p>;
  }
  if (item.status === "in_progress") {
    return <p className="tool-search-empty">{t("正在列出文件…")}</p>;
  }
  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const paths = stringArrayField(dataObj, "paths");
  const truncated = booleanField(dataObj, "truncated");

  if (paths.length === 0) {
    return (
      <p className="tool-search-empty">
        {toolCall.resultHash ? t("结果内容较大，请点击下方查看完整结果") : t("目录为空或未找到文件")}
      </p>
    );
  }

  const openFileHandler = onOpenFile ?? actions?.openFile;
  const shown = expanded ? paths : paths.slice(0, LIST_FILES_PREVIEW_LIMIT);
  const hasMore = paths.length > LIST_FILES_PREVIEW_LIMIT;

  return (
    <div className="tool-list-files-wrap">
      <div className="tool-file-list" role="list">
        {shown.map((entryPath) => {
          const isDir = entryPath.endsWith("/");
          const clickable = Boolean(openFileHandler && canOpenWorkspaceFilePath(entryPath, actions));
          return (
            <div key={entryPath} className="tool-file-entry" role="listitem">
              {isDir ? (
                <span className="tool-list-dir" title={entryPath}>{entryPath}</span>
              ) : clickable && openFileHandler ? (
                <button
                  type="button"
                  className="tool-file-link"
                  title={t("打开文件：{{entryPath}}", { entryPath })}
                  onClick={() => openFileHandler(entryPath)}
                >
                  {entryPath}
                </button>
              ) : (
                <span className="tool-file-link" title={entryPath}>{entryPath}</span>
              )}
            </div>
          );
        })}
      </div>
      {hasMore && (
        <button
          type="button"
          className="mcp-inline-action"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? t("收起") : t("展开全部（共 {{count}} 项）", { count: paths.length })}
        </button>
      )}
      {truncated && !toolCall.resultHash && (
        <p className="tool-search-empty">{t("已显示前 {{count}} 项，更多条目已截断", { count: paths.length })}</p>
      )}
    </div>
  );
}

function SearchTextResultsViewer({
  toolCall,
  item,
  onOpenFile,
  isError,
  errorSummary,
}: {
  toolCall: ToolCall;
  item: Item;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  const actions = useArtifacts();
  const queries = useContext(SearchTextQueriesContext);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const search = searchTextQuery(toolCall, queries);
  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const matches = searchTextMatches(dataObj);
  const view = useMemo(
    () => buildSearchTextResults(matches, search?.query ?? "", search?.regex ?? false),
    // `matches` is derived from resultJson.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toolCall.resultJson, search?.query, search?.regex],
  );
  if (isError) {
    return <p className="tool-summary--error">{errorSummary || t("搜索失败")}</p>;
  }
  if (item.status === "in_progress") {
    return <p className="tool-search-empty">{t("正在搜索中…")}</p>;
  }
  if (resultObj.code === "search_running" || dataObj.truncationReason === "search_running") {
    return <p className="tool-search-empty">{t("搜索仍在后台继续，稍后将返回命中结果")}</p>;
  }
  const truncated = booleanField(dataObj, "truncated");

  if (view.files.length === 0) {
    return (
      <p className="tool-search-empty">
        {toolCall.resultHash ? t("结果内容较大，请点击下方查看完整结果") : t("未找到匹配结果")}
      </p>
    );
  }

  const openFileHandler = onOpenFile ?? actions?.openFile;
  const initialFiles = initialVisibleFileCount(view.files, SEARCH_TEXT_HITS_PER_FILE, SEARCH_TEXT_PREVIEW_LIMIT);
  const shownFiles = showAllFiles ? view.files : view.files.slice(0, initialFiles);
  const hiddenFiles = view.files.length - initialFiles;
  const lineDigits = Math.max(1, ...matches.map((match) => String(match.line ?? "").length));
  const toggleFile = (path: string) => setExpandedFiles((current) => {
    const next = new Set(current);
    if (!next.delete(path)) next.add(path);
    return next;
  });

  return (
    <div className="tool-text-search-wrap" style={{ "--tool-search-line-digits": lineDigits } as CSSProperties}>
      {view.root && (
        <div className="tool-text-search-root" title={view.root}><bdi>{view.root}</bdi></div>
      )}
      <div className="tool-text-search-files" role="list">
        {shownFiles.map((file) => (
          <SearchTextFile
            key={file.path}
            file={file}
            expanded={expandedFiles.has(file.path)}
            onToggle={() => toggleFile(file.path)}
            onOpen={openFileHandler && canOpenWorkspaceFilePath(file.path, actions) ? openFileHandler : undefined}
          />
        ))}
      </div>
      {hiddenFiles > 0 && (
        <button
          type="button"
          className="mcp-inline-action"
          onClick={() => setShowAllFiles((current) => !current)}
        >
          {showAllFiles ? t("收起") : t("显示其余 {{count}} 个文件", { count: hiddenFiles })}
        </button>
      )}
      {truncated && !toolCall.resultHash && (
        <p className="tool-search-empty">{t("命中结果已截断")}</p>
      )}
    </div>
  );
}

function searchTextMatches(data: Record<string, unknown>): SearchTextMatch[] {
  const raw = Array.isArray(data.matches) ? data.matches : [];
  return raw
    .filter((match): match is Record<string, unknown> => Boolean(match) && typeof match === "object")
    .map((match) => ({
      path: stringField(match, "path"),
      line: numberField(match, "line"),
      column: numberField(match, "column"),
      preview: stringField(match, "preview"),
    }))
    .filter((match) => match.path);
}

function SearchTextFile({
  file,
  expanded,
  onToggle,
  onOpen,
}: {
  file: SearchTextFileGroup;
  expanded: boolean;
  onToggle: () => void;
  onOpen?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
}) {
  const shownHits = expanded ? file.hits : file.hits.slice(0, SEARCH_TEXT_HITS_PER_FILE);
  const moreHits = file.hits.length - SEARCH_TEXT_HITS_PER_FILE;
  const headContent = (
    <>
      <span className="tool-text-search-file-name">{file.name}</span>
      {file.directory && <span className="tool-text-search-file-dir"><bdi>{file.directory}</bdi></span>}
      <span className="tool-text-search-file-count">{file.hits.length}</span>
    </>
  );
  return (
    <div className="tool-text-search-file" role="listitem">
      {onOpen ? (
        <button
          type="button"
          className="tool-text-search-file-head"
          title={t("打开文件：{{path}}", { path: file.path })}
          aria-label={t("{{path}}，{{count}} 处", { path: file.path, count: file.hits.length })}
          onClick={() => onOpen(file.path)}
        >
          {headContent}
        </button>
      ) : (
        <span className="tool-text-search-file-head" title={file.path}>{headContent}</span>
      )}
      <div className="tool-text-search-hits" role="list">
        {shownHits.map((hit, index) => (
          <SearchTextHit key={`${hit.line ?? ""}:${hit.column ?? ""}:${index}`} path={file.path} hit={hit} onOpen={onOpen} />
        ))}
      </div>
      {moreHits > 0 && (
        <button type="button" className="tool-text-search-more" onClick={onToggle}>
          {expanded ? t("收起") : t("还有 {{count}} 处", { count: moreHits })}
        </button>
      )}
    </div>
  );
}

function SearchTextHit({
  path,
  hit,
  onOpen,
}: {
  path: string;
  hit: SearchTextHitView;
  onOpen?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
}) {
  const location = hit.line !== undefined ? `${path}:${hit.line}` : path;
  const content = (
    <>
      <span className="tool-text-search-line">{hit.line ?? ""}</span>
      <span className="tool-text-search-preview">
        {hit.leadingEllipsis && <span className="tool-text-search-ellipsis">…</span>}
        {highlightedSearchText(hit)}
      </span>
    </>
  );
  const preview = hit.preview.trim();
  const title = preview ? `${location}\n${preview}` : location;
  const label = [hit.line !== undefined ? t("第 {{line}} 行", { line: hit.line }) : "", preview].filter(Boolean).join(" ");
  return (
    <div role="listitem">
      {onOpen ? (
        <button
          type="button"
          className="tool-text-search-hit"
          title={title}
          aria-label={label}
          onClick={() => onOpen(path, hit.line !== undefined ? { line: hit.line, ...(hit.column !== undefined ? { column: hit.column } : {}) } : undefined)}
        >
          {content}
        </button>
      ) : (
        <div className="tool-text-search-hit" title={title}>{content}</div>
      )}
    </div>
  );
}

function highlightedSearchText(hit: SearchTextHitView): ReactNode[] {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of hit.highlights) {
    if (range.start > cursor) parts.push(hit.text.slice(cursor, range.start));
    parts.push(<mark key={range.start} className="tool-text-search-match">{hit.text.slice(range.start, range.end)}</mark>);
    cursor = range.end;
  }
  if (cursor < hit.text.length) parts.push(hit.text.slice(cursor));
  return parts;
}

function historyMatchKindLabel(kind: string, toolName?: string): string {
  if (kind === "user") return t("提问");
  if (kind === "assistant") return t("回答");
  if (kind === "tool") return toolName || t("工具");
  return "";
}

function SearchHistoryResultsViewer({
  toolCall,
  item,
  onOpenHistoryMatch,
  isError,
  errorSummary,
}: {
  toolCall: ToolCall;
  item: Item;
  onOpenHistoryMatch?: ((target: { sessionId: string; itemId?: string | undefined; query?: string | undefined }) => void) | undefined;
  isError: boolean;
  errorSummary?: string | undefined;
}) {
  const inputContext = useInputContext();
  if (isError) {
    return <p className="tool-summary--error">{errorSummary || t("搜索会话历史失败")}</p>;
  }
  if (item.status === "in_progress") {
    return <p className="tool-search-empty">{t("正在搜索会话历史…")}</p>;
  }
  const args = parseObject(toolCall.argumentsJson);
  const resultObj = parseObject(toolCall.resultJson);
  const dataObj = objectField(resultObj, "data");
  const query = stringField(args, "query") || stringField(dataObj, "query");
  const rawMatches = Array.isArray(dataObj.matches) ? dataObj.matches : [];
  const matches = rawMatches.filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object");

  if (matches.length === 0) {
    return (
      <p className="tool-search-empty">
        {toolCall.resultHash ? t("结果内容较大，请点击下方查看完整结果") : t("未找到匹配的会话历史")}
      </p>
    );
  }

  const jumpToMatch = (sessionId: string, itemId?: string) => {
    if (onOpenHistoryMatch) {
      onOpenHistoryMatch({ sessionId, ...(itemId ? { itemId } : {}), ...(query ? { query } : {}) });
      return;
    }
    inputContext?.navigateToSession?.(sessionId);
  };

  const hasCrossSessionMatches = matches.some((match) => Boolean(stringField(match, "sessionId")));
  const canNavigateCrossSession = Boolean(onOpenHistoryMatch || inputContext?.navigateToSession);
  const complete = dataObj.complete;

  if (hasCrossSessionMatches) {
    const groups: Array<{
      sessionId: string;
      sessionTitle: string;
      date: string;
      hits: Array<{ itemId: string; kind: string; snippet: string }>;
    }> = [];
    const bySession = new Map<string, (typeof groups)[number]>();
    for (const match of matches) {
      const sessionId = stringField(match, "sessionId");
      if (!sessionId) continue;
      let group = bySession.get(sessionId);
      if (!group) {
        group = {
          sessionId,
          sessionTitle: stringField(match, "sessionTitle"),
          date: stringField(match, "date"),
          hits: [],
        };
        bySession.set(sessionId, group);
        groups.push(group);
      }
      group.hits.push({
        itemId: stringField(match, "itemId"),
        kind: stringField(match, "kind"),
        snippet: stringField(match, "snippet"),
      });
    }

    return (
      <div className="tool-history-results" role="list">
        {groups.map((group) => (
          <div key={group.sessionId} className="tool-history-group" role="listitem">
            <div className="tool-history-session-row">
              {canNavigateCrossSession ? (
                <button
                  type="button"
                  className="tool-file-link tool-history-session-btn"
                  title={group.sessionTitle ? t("跳转到会话：{{sessionTitle}}", { sessionTitle: group.sessionTitle }) : t("跳转到会话 {{sessionId}}", { sessionId: group.sessionId })}
                  onClick={() => jumpToMatch(group.sessionId, group.hits[0]?.itemId)}
                >
                  {group.sessionTitle || t("未命名会话")}
                </button>
              ) : (
                <span className="tool-history-session-title">{group.sessionTitle || t("未命名会话")}</span>
              )}
              {(group.date || group.hits.length > 1) && (
                <span className="tool-history-session-meta">
                  {[group.date, group.hits.length > 1 ? t("{{count}} 条匹配", { count: group.hits.length }) : ""].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
            {group.hits.map((hit, index) => {
              const kindLabel = historyMatchKindLabel(hit.kind);
              const clickable = Boolean(canNavigateCrossSession && hit.itemId);
              return clickable ? (
                <button
                  key={hit.itemId || index}
                  type="button"
                  className="tool-history-hit-btn"
                  title={t("跳转到该条消息")}
                  onClick={() => jumpToMatch(group.sessionId, hit.itemId)}
                >
                  {kindLabel && <span className="tool-history-kind">{kindLabel}</span>}
                  <span className="tool-history-snippet">{hit.snippet}</span>
                </button>
              ) : (
                <div key={hit.itemId || index} className="tool-history-hit-row">
                  {kindLabel && <span className="tool-history-kind">{kindLabel}</span>}
                  <span className="tool-history-snippet">{hit.snippet}</span>
                </div>
              );
            })}
          </div>
        ))}
        {complete === false && <p className="tool-search-empty">{t("仅显示部分最近匹配会话")}</p>}
      </div>
    );
  }

  return (
    <div className="tool-history-results" role="list">
      {matches.map((match, index) => {
        const itemId = stringField(match, "itemId");
        const kind = stringField(match, "kind");
        const toolName = stringField(match, "toolName");
        const snippet = stringField(match, "snippet");
        const kindLabel = historyMatchKindLabel(kind, toolName);
        const clickable = Boolean(onOpenHistoryMatch && itemId && (kind === "user" || kind === "assistant"));
        return clickable ? (
          <button
            key={itemId || index}
            type="button"
            className="tool-history-hit-btn"
            title={t("定位到当前会话消息")}
            onClick={() => jumpToMatch(item.sessionId, itemId)}
          >
            {kindLabel && <span className="tool-history-kind">{kindLabel}</span>}
            <span className="tool-history-snippet">{snippet}</span>
          </button>
        ) : (
          <div key={itemId || index} className="tool-history-hit-row" role="listitem">
            {kindLabel && <span className="tool-history-kind">{kindLabel}</span>}
            <span className="tool-history-snippet">{snippet}</span>
          </div>
        );
      })}
      {complete === false && <p className="tool-search-empty">{t("仅显示部分最近匹配结果")}</p>}
    </div>
  );
}

function GoalUpdateBody({
  toolCall,
  isError,
  summary,
}: {
  toolCall: ToolCall;
  isError: boolean;
  summary: string;
}) {
  if (isError) {
    return <p className="tool-summary--error">{summary}</p>;
  }
  const args = parseObject(toolCall.argumentsJson);
  const declaredStatus = stringField(args, "status");
  const declaredSummary = stringField(args, "summary").trim();
  const statusHint = declaredStatus === "complete"
    ? t("声明状态：已完成")
    : declaredStatus === "blocked"
    ? t("声明状态：已受阻")
    : "";
  return (
    <div className="tool-goal-body">
      {statusHint && <p className="tool-goal-status">{statusHint}</p>}
      {declaredSummary && <p className="tool-goal-summary">{declaredSummary}</p>}
      {summary && <p>{summary}</p>}
    </div>
  );
}

function SkillReadToolItem({
  item,
  toolCall,
  agents,
}: {
  item: Item;
  toolCall: ToolCall;
  agents?: AgentSummary[] | undefined;
}) {
  const [previewSkill, setPreviewSkill] = useState<{ qualifiedId: string; name: string; description?: string | undefined } | null>(null);
  const { qualifiedId, name: skillName, description: skillDesc } = extractSkillInfo(toolCall);
  const running = item.status === "in_progress";
  const resultObj = parseObject(toolCall.resultJson);
  const isError = Boolean(
    resultObj.outcome === "error"
    || (typeof resultObj.code === "string" && resultObj.code && resultObj.code !== "ok")
    || item.status === "failed"
    || item.status === "declined"
    || item.status === "canceled"
    || toolCall.status === "failed"
    || toolCall.status === "canceled",
  );

  if (isReconciliationGate(resultObj)) {
    const summaryText = toolSummary(toolCall, item.status, agents);
    return (
      <div className="tool-item tool-item--read-done" title={summaryText}>
        <span className="tool-icon" aria-hidden="true">
          <SkillIcon />
        </span>
        <span>{summaryText}</span>
      </div>
    );
  }

  const errSummary = safeToolSummary(toolCall.resultJson, item.status);
  const titleText = isError && errSummary ? errSummary : undefined;
  const isResource = toolCall.toolName === "skill_read_resource";
  const suffix = isResource ? t("技能包") : t("技能 SKILL.md");
  const actionPrefix = running
    ? t("正在读取")
    : (item.status === "completed" ? t("已读取") : t("{{statusLabel}} 读取", { statusLabel: statusLabel(item.status) }));

  const handleOpenPreview = () => {
    if (!qualifiedId && !skillName) return;
    setPreviewSkill({
      qualifiedId: qualifiedId || skillName,
      name: skillName || qualifiedId,
      description: skillDesc,
    });
  };

  return (
    <>
      <div className="tool-item tool-item--read-done" title={titleText}>
        <span className="tool-icon" aria-hidden="true">
          <SkillIcon />
        </span>
        <span>
          {actionPrefix}
          {wordSpace()}
          {skillName ? (
            <button
              type="button"
              className="tool-file-link"
              title={t("查看技能详情：{{skillName}}", { skillName })}
              onClick={handleOpenPreview}
            >
              {skillName}
            </button>
          ) : null}
          {wordSpace()}
          {suffix}
        </span>
      </div>
      {previewSkill && (
        <SkillDetailDialog
          skill={{
            qualifiedId: previewSkill.qualifiedId,
            name: previewSkill.name,
            description: previewSkill.description,
            enabled: true,
            available: true,
          }}
          readOnly
          onClose={() => setPreviewSkill(null)}
        />
      )}
    </>
  );
}

const ToolItem = memo(function ToolItem({
  item,
  toolCall,
  approvalBadge,
  onOpenFile,
  onOpenHistoryMatch,
  agents,
  onOpenSubagent,
}: {
  item: Item;
  toolCall: ToolCall;
  approvalBadge?: ApprovalInlineBadgeData | undefined;
  onOpenFile?: ((path: string, position?: WorkspaceFilePosition) => void) | undefined;
  onOpenHistoryMatch?: ((target: { sessionId: string; itemId?: string | undefined; query?: string | undefined }) => void) | undefined;
  agents?: AgentSummary[] | undefined;
  onOpenSubagent?: ((target?: { id?: string | undefined; taskName?: string | undefined }) => void) | undefined;
}) {
  useLanguage();
  const details = useLazyDetails(false);
  const mcpNames = useContext(McpPluginNamesContext);
  const searchQueries = useContext(SearchTextQueriesContext);

  if (isSubagentTool(toolCall.toolName)) {
    const { id: agentId, name: agentName } = extractSubagentInfo(toolCall, agents);
    const resultObj = parseObject(toolCall.resultJson);
    const isError = Boolean(
      resultObj.outcome === "error"
      || (typeof resultObj.code === "string" && resultObj.code && resultObj.code !== "ok")
      || item.status === "failed"
      || item.status === "declined"
      || item.status === "canceled"
      || toolCall.status === "failed"
      || toolCall.status === "canceled"
      || isReconciliationGate(resultObj),
    );
    const errSummary = safeToolSummary(toolCall.resultJson, item.status);
    const actionLabel = subagentActionLabel(toolCall.toolName, item.status, isError, resultObj);
    const titleText = isError && errSummary ? errSummary : undefined;

    return (
      <div className="tool-item tool-item--read-done" title={titleText}>
        <span className="tool-icon" aria-hidden="true">
          <SubagentToolIcon />
        </span>
        <span>
          {agentName ? (
            <>
              {actionLabel}
              {" · "}
              {onOpenSubagent ? (
                <button
                  type="button"
                  className="tool-file-link"
                  onClick={() => onOpenSubagent({ id: agentId, taskName: agentName })}
                >
                  {agentName}
                </button>
              ) : (
                agentName
              )}
            </>
          ) : (
            onOpenSubagent ? (
              <button
                type="button"
                className="tool-file-link"
                onClick={() => onOpenSubagent()}
              >
                {actionLabel}
              </button>
            ) : (
              actionLabel
            )
          )}
        </span>
      </div>
    );
  }

  if (isTeamCoordinationTool(toolCall.toolName)) {
    return <TeamToolItem item={item} toolCall={toolCall} details={details} />;
  }

  const toolResult = parseObject(toolCall.resultJson);
  if (toolCall.toolName === "automation" && toolCall.provenance?.kind === "builtin" && toolCall.provenance.sourceId === "eidos.automation" && toolResult.outcome === "success") {
    const data = toolResult.data && typeof toolResult.data === "object" ? toolResult.data as Record<string, unknown> : {};
    const arguments_ = parseObject(toolCall.argumentsJson);
    return <AutomationToolCard response={data.response} mode={arguments_.mode} schedule={arguments_.schedule} />;
  }
  if (toolCall.toolName === "request_user_input"
    && (item.status === "in_progress" || (item.status === "completed" && toolResult.outcome === "success"))) {
    const args = parseObject(toolCall.argumentsJson);
    const questions = Array.isArray(args.questions)
      ? (args.questions as Array<{ id: string; question: string; options?: Array<{ id: string; label: string }> }>)
      : [];
    const isWaiting = item.status === "in_progress";

    if (isWaiting) {
      return (
        <div className="tool-item tool-item--user-input tool-item--user-input-waiting">
          <div className="tool-user-input-header">
            <span className="tool-icon tool-icon--question" aria-hidden="true">
              <QuestionCircleIcon />
            </span>
            <span className="tool-user-input-title">
              {t("正在询问 {{value}}", { value: questions.length > 1 ? t("{{count}} 个问题", { count: questions.length }) : t("问题", { context: "inline" }) })}
            </span>
          </div>
          <div className="tool-user-input-waiting-row">
            <span className="tool-waiting-dots" aria-hidden="true">
              <WaitingDotsIcon />
            </span>
            <span className="tool-waiting-text">{t("正在等待你的回答")}</span>
          </div>
        </div>
      );
    }

    const resultObj = parseObject(toolCall.resultJson);
    const dataObj = objectField(resultObj, "data");
    const responseObj = objectField(dataObj, "response") || objectField(resultObj, "response");
    const isSkippedAll = responseObj?.status === "skipped";
    const answers = Array.isArray(responseObj?.answers)
      ? (responseObj.answers as Array<{ questionId: string; optionIds?: string[]; text?: string }>)
      : [];

    return (
      <details className="tool-item tool-item--user-input" open={details.open} onToggle={details.onToggle}>
        <summary>
          <span className="tool-icon tool-icon--question" aria-hidden="true">
            <QuestionCircleIcon />
          </span>
          <span>{t("已询问 {{value}}", { value: questions.length > 0 ? t("{{count}} 个问题", { count: questions.length }) : t("问题", { context: "inline" }) })}</span>
        </summary>
        <div className="tool-body tool-body--user-input">
          {questions.map((q) => {
            const answer = answers.find((a) => a.questionId === q.id);
            const optionLabels = (answer?.optionIds ?? [])
              .map((id) => q.options?.find((opt) => opt.id === id)?.label ?? id);
            const answerText = answer?.text?.trim();
            const answerParts = [...optionLabels, ...(answerText ? [answerText] : [])];

            const displayAnswer = isSkippedAll
              ? t("已跳过")
              : answerParts.length > 0
                ? answerParts.join(t("；"))
                : t("未收到回答");

            return (
              <div key={q.id} className="tool-user-input-entry">
                <p className="tool-user-input-question">{q.question}</p>
                <p className="tool-user-input-answer">{displayAnswer}</p>
              </div>
            );
          })}
        </div>
      </details>
    );
  }

  if (isMemoryTool(toolCall.toolName)) {
    const resultObj = parseObject(toolCall.resultJson);
    const isError = Boolean(
      resultObj.outcome === "error"
      || (typeof resultObj.code === "string" && resultObj.code && resultObj.code !== "ok")
      || item.status === "failed"
      || item.status === "declined"
      || item.status === "canceled"
      || toolCall.status === "failed"
      || toolCall.status === "canceled"
      || isReconciliationGate(resultObj),
    );
    const errSummary = safeToolSummary(toolCall.resultJson, item.status);
    const summaryText = toolSummary(toolCall, item.status, agents);
    const titleText = isError && errSummary ? errSummary : summaryText;

    return (
      <div className="tool-item tool-item--read-done" title={titleText}>
        <span className="tool-icon" aria-hidden="true">
          <MemoryIcon />
        </span>
        <span>{summaryText}</span>
      </div>
    );
  }

  if (isSkillReadTool(toolCall.toolName)) {
    return <SkillReadToolItem item={item} toolCall={toolCall} agents={agents} />;
  }

  if (toolCall.toolName === "read_tool_output") {
    const resultObj = parseObject(toolCall.resultJson);
    const isError = Boolean(
      resultObj.outcome === "error"
      || (typeof resultObj.code === "string" && resultObj.code && resultObj.code !== "ok")
      || item.status === "failed"
      || item.status === "declined"
      || item.status === "canceled"
      || toolCall.status === "failed"
      || toolCall.status === "canceled"
      || isReconciliationGate(resultObj),
    );
    const errSummary = safeToolSummary(toolCall.resultJson, item.status);
    const summaryText = toolSummary(toolCall, item.status, agents);
    const titleText = isError && errSummary ? errSummary : summaryText;

    return (
      <div className="tool-item tool-item--read-done" title={titleText}>
        <span className="tool-icon" aria-hidden="true">
          <ShellIcon />
        </span>
        <span>{summaryText}</span>
      </div>
    );
  }

  const isReadFile = ["read_file", "read_file_range"].includes(toolCall.toolName);
  const isDoneRead = isReadFile && item.status === "completed";

  // Completed read_file / read_file_range: render as a static row — no arrow, no body, filename as clickable link
  if (isDoneRead) {
    const args = parseObject(toolCall.argumentsJson);
    const resultData = objectField(parseObject(toolCall.resultJson), "data");
    const filePath = stringField(args, "path") || stringField(args, "filePath") || stringField(resultData, "path");
    const displayName = filePath ? pathBasename(filePath) : t("文件", { context: "inline" });
    const startLine = toolCall.toolName === "read_file_range"
      ? (numberField(resultData, "startLine") ?? numberField(args, "startLine"))
      : undefined;
    const endLine = toolCall.toolName === "read_file_range"
      ? (numberField(resultData, "endLine") ?? numberField(args, "endLine"))
      : undefined;
    const lineRange = toolCall.toolName === "read_file_range" ? formatLineRange(startLine, endLine) : "";
    return (
      <div className="tool-item tool-item--read-done">
        <span className="tool-icon" aria-hidden="true"><FileReadIcon /></span>
        <span>
          {t("已读取")}{" "}
          {filePath && onOpenFile ? (
            <button
              type="button"
              className="tool-file-link"
              title={lineRange ? `${filePath} · ${lineRange}` : filePath}
              onClick={() => (
                startLine !== undefined
                  ? onOpenFile(filePath, { line: startLine })
                  : onOpenFile(filePath)
              )}
            >
              {displayName}
            </button>
          ) : (
            displayName
          )}
          {lineRange ? ` · ${lineRange}` : ""}
        </span>
      </div>
    );
  }

  const result = parseObject(toolCall.resultJson);
  const isDeclareOutputs = toolCall.toolName === "declare_outputs";
  const isViewImage = toolCall.toolName === "view_image";
  const isWebSearch = toolCall.toolName === "web_search";
  const isToolSearch = toolCall.toolName === "tool_search";
  const isListFiles = toolCall.toolName === "list_files";
  const isSearchText = toolCall.toolName === "search_text" || toolCall.toolName === "search_text_wait";
  const isSearchHistory = toolCall.toolName === "search_history";
  const isUpdateGoal = toolCall.toolName === "update_goal";
  const isError = toolCallFailed(item, toolCall, result);

  if (toolCall.toolName === "request_permissions" && !isError) {
    const summaryText = toolSummary(toolCall, item.status, agents);
    return (
      <div className="tool-item tool-item--read-done" title={summaryText}>
        <span className="tool-icon" aria-hidden="true">
          {toolIcon(toolCall.toolName)}
        </span>
        <span>{summaryText}</span>
        {approvalBadge && (
          <span
            className={`approval-inline-badge approval-inline-badge--${approvalBadge.tone}`}
            title={approvalBadge.title}
          >
            {approvalBadge.label}
          </span>
        )}
      </div>
    );
  }
  const summary = safeToolSummary(toolCall.resultJson, item.status);
  const isRedundantFileSummary = Boolean(
    summary && (
      /^Success\.\s*Updated the following files:/i.test(summary)
      || summary === "File change committed"
      || (isViewImage && summary === "Image loaded")
    ),
  );
  const showSummary = (!isDeclareOutputs || isError) && !isRedundantFileSummary;
  const browserTool = browserToolName(toolCall.toolName);
  const filePaths = toolFilePaths(toolCall);
  const patchFileHeader = (toolCall.toolName === "apply_patch" || toolCall.toolName === "team_integrate")
    && item.kind === "file_change"
    && Boolean(toolCall.changeDiff || toolCall.changeDiffHash);

  return (
    <details className="tool-item" open={details.open} onToggle={details.onToggle}>
      <summary>
        <span className="tool-icon" aria-hidden="true">{toolIcon(toolCall.toolName, toolCall.argumentsJson, toolCall.resultJson)}</span>
        <span>{toolSummary(toolCall, item.status, agents, mcpNames, searchQueries)}</span>
        {approvalBadge && (
          <span
            className={`approval-inline-badge approval-inline-badge--${approvalBadge.tone}`}
            title={approvalBadge.title}
          >
            {approvalBadge.label}
          </span>
        )}
      </summary>
      {details.mounted && <div className="tool-body">
        {isViewImage ? (
          <ViewImageViewer
            item={item}
            toolCall={toolCall}
            onOpenFile={onOpenFile}
            isError={isError}
            errorSummary={isError ? summary : undefined}
          />
        ) : isWebSearch ? (
          <WebSearchResultsViewer
            toolCall={toolCall}
            item={item}
            isError={isError}
            errorSummary={isError ? summary : undefined}
          />
        ) : isToolSearch ? (
          <ToolSearchResultsViewer
            toolCall={toolCall}
            item={item}
            isError={isError}
            errorSummary={isError ? summary : undefined}
          />
        ) : isListFiles ? (
          <>
            <ListFilesResultsViewer
              toolCall={toolCall}
              item={item}
              onOpenFile={onOpenFile}
              isError={isError}
              errorSummary={isError ? summary : undefined}
            />
            {toolCall.resultHash && <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result" sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes!} />}
          </>
        ) : isSearchText ? (
          <>
            <SearchTextResultsViewer
              toolCall={toolCall}
              item={item}
              onOpenFile={onOpenFile}
              isError={isError}
              errorSummary={isError ? summary : undefined}
            />
            {toolCall.resultHash && <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result" sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes!} />}
          </>
        ) : isSearchHistory ? (
          <>
            <SearchHistoryResultsViewer
              toolCall={toolCall}
              item={item}
              onOpenHistoryMatch={onOpenHistoryMatch}
              isError={isError}
              errorSummary={isError ? summary : undefined}
            />
            {toolCall.resultHash && <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result" sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes!} />}
          </>
        ) : toolCall.toolName === "run_remote_shell" ? (
          <RemoteShellResult item={item} toolCall={toolCall} result={result} />
        ) : isUpdateGoal ? (
          <GoalUpdateBody
            toolCall={toolCall}
            isError={isError}
            summary={summary}
          />
        ) : browserTool ? (
          <BrowserToolBody item={item} toolCall={toolCall} tool={browserTool} isError={isError} />
        ) : isMcpTool(toolCall) ? (
          <McpToolBody item={item} toolCall={toolCall} isError={isError} />
        ) : (
          <>
            {showSummary && summary && (
              <p className={isError ? "tool-summary--error" : undefined}>{summary}</p>
            )}
            {filePaths.length > 0 && !patchFileHeader && (
              <div className="tool-file-list">
                {filePaths.map((path) => (
                  <div key={path} className="tool-file-entry">
                    {onOpenFile ? (
                      <button
                        type="button"
                        className="tool-file-link"
                        title={t("打开当前文件：{{path}}", { path })}
                        onClick={() => onOpenFile(path)}
                      >
                        {item.kind === "file_change" ? pathBasename(path) : path}
                      </button>
                    ) : (
                      <span className="tool-file-link" title={path}>{item.kind === "file_change" ? pathBasename(path) : path}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {item.kind === "file_change" && (toolCall.changeDiff || toolCall.changeDiffHash) && (
              <>
                {toolCall.status !== "completed" && (
                  <p className="feed-label">
                    {toolCall.status === "running" ? t("准备或执行中的变更") : t("计划变更（可能只完成部分写入）")}
                  </p>
                )}
                {toolCall.changeDiffHash
                  ? <ToolTextView key={toolCall.changeDiffHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="diff" sha256={toolCall.changeDiffHash} totalBytes={toolCall.changeDiffBytes!} onOpenFile={patchFileHeader ? onOpenFile : undefined} />
                  : <DiffViewer diff={toolCall.changeDiff} title={t("代码变更")} onOpenFile={patchFileHeader ? onOpenFile : undefined} />}
              </>
            )}
            {toolCall.resultHash && <ToolTextView key={toolCall.resultHash} sessionId={item.sessionId} toolCallId={toolCall.id} field="result" sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes!} />}
          </>
        )}
      </div>}
    </details>
  );
});

function RemoteShellResult({ item, toolCall, result }: {
  item: Item; toolCall: ToolCall; result: Record<string, unknown>;
}) {
  const command = stringField(parseObject(toolCall.argumentsJson), "command");
  const data = objectField(result, "data");
  const stdout = stringField(data, "stdout");
  const stderr = stringField(data, "stderr");
  const exitCode = numberField(data, "exitCode");
  return <>
    {command && <pre className="shell-output" aria-label={t("远端命令")}>{command}</pre>}
    {result.reconciliationRequired === true
      ? <p className="tool-summary--error">{t("SSH 没有确认命令如何退出，远端可能已发生变更。")}</p>
      : exitCode !== undefined
        ? <p>{t("退出码 {{exitCode}}", { exitCode })}</p>
        : <p>{safeToolSummary(toolCall.resultJson, item.status)}</p>}
    {stdout && <pre className="shell-output" aria-label={t("远端标准输出")}>{stdout}</pre>}
    {stderr && <pre className="shell-output shell-output--error" aria-label={t("远端标准错误")}>{stderr}</pre>}
    {data.truncated === true && <p>{t("输出已截断。")}</p>}
    {toolCall.resultHash && <ToolTextView sessionId={item.sessionId} toolCallId={toolCall.id}
      field="result" sha256={toolCall.resultHash} totalBytes={toolCall.resultBytes!} />}
  </>;
}

function ProcessLabel({ run }: { run: Run }) {
  const now = useCurrentTime(!TERMINAL_RUN_STATUSES.has(run.status));
  const duration = Math.max(0, (run.completedAt ?? now) - (run.startedAt ?? run.createdAt));
  const prefix = TERMINAL_RUN_STATUSES.has(run.status)
    ? t("已处理")
    : t("正在处理");
  return <span>{prefix} {formatDuration(duration)}</span>;
}

function RetryBadge({ retries, run }: { retries: readonly ModelRetryActivity[]; run: Run }) {
  const count = totalModelRetries(retries);
  if (count === 0) return null;
  const failed = retries.some((activity) => activity.status === "failed") || (run.status === "failed" && retries.at(-1)?.status !== "recovered");
  return <span className={`retry-pill${failed ? " retry-pill--failed" : ""}`}>{t("重试 {{count}} 次", { count })}</span>;
}

function RunNotice({ run, retry, onOpenModelSettings }: {
  run: Run;
  retry?: ModelRetryActivity | undefined;
  onOpenModelSettings?: (() => void) | undefined;
}) {
  if (run.status === "succeeded") return null;
  const failure = modelFailurePresentation(run, retry);
  if (failure) return <ModelFailureNotice presentation={failure} onOpenModelSettings={onOpenModelSettings} />;
  const presentation = terminalRunPresentation(run);
  const active = presentation ?? activeRunPresentation(run);
  if (!active || ["queued", "running", "finalizing"].includes(run.status)) return null;
  return (
    <p className={`run-notice run-notice--${active.tone}`} role={active.tone === "error" ? "alert" : "status"}>
      {active.label}
    </p>
  );
}

function groupItemsByRun(items: Item[]): Array<{ runId: string; items: Item[] }> {
  const groups: Array<{ runId: string; items: Item[] }> = [];
  const byRun = new Map<string, Item[]>();
  for (const item of items) {
    let group = byRun.get(item.runId);
    if (!group) {
      group = [];
      byRun.set(item.runId, group);
      groups.push({ runId: item.runId, items: group });
    }
    group.push(item);
  }
  return groups;
}

export function splitRunIntoSegments(
  items: Item[],
  activities: readonly ContextCompactionActivity[] = [],
  retries: readonly ModelRetryActivity[] = EMPTY_RETRIES,
  /** The Run has not reached a terminal status. */
  working = false,
): Segment[] {
  const sourceSegments: Item[][] = [];
  for (const item of [...items].sort((a, b) => a.ordinal - b.ordinal)) {
    if ((item.kind === "user_message" && item.ordinal <= 1) || sourceSegments.length === 0) {
      sourceSegments.push([]);
    }
    const current = sourceSegments.at(-1);
    if (current) current.push(item);
  }
  return sourceSegments.map((segmentItems, index) => {
    const user = segmentItems.find((item) => item.kind === "user_message" && item.ordinal <= 1);
    const body = segmentItems.filter((item) => item !== user);
    const nextUserAt = sourceSegments[index + 1]?.[0]?.createdAt ?? Infinity;
    const compactions = activities.filter((activity) => activity.startedAt >= (user?.createdAt ?? 0) && activity.startedAt < nextUserAt);
    const segmentRetries = retries.filter((activity) => activity.startedAt >= (user?.createdAt ?? 0) && activity.startedAt < nextUserAt);
    const lastCompactionAt = Math.max(-Infinity, ...compactions.map((activity) => activity.startedAt));
    const processTools = body.filter(
      (item) => item.kind !== "assistant_message" && item.toolCall?.toolName !== "write_plan",
    );
    // A failed draft that the Run moved past (a rejected tool call, a retried
    // stream) is progress, not an unfinished answer; only the last one is.
    const lastBodyOrdinal = Math.max(-Infinity, ...body.map((item) => item.ordinal));
    const supersededDraft = (item: Item) => item.kind === "assistant_message"
      && item.status === "failed" && item.incomplete === true && item.ordinal < lastBodyOrdinal;
    const hasSupersededDrafts = body.some(supersededDraft);
    // A Run has one answer: its last message. The Runtime completes that answer in
    // the same transaction as the Run, so a finished message is a progress note
    // when a later message follows it or while the Run is still working. Only a
    // message still streaming may become the answer before the Run ends.
    const lastSegment = index === sourceSegments.length - 1;
    const lastMessageOrdinal = Math.max(-Infinity, ...body
      .filter((item) => item.kind === "assistant_message").map((item) => item.ordinal));
    const progressNote = (item: Item) => item.kind === "assistant_message" && item.status !== "in_progress"
      && (item.ordinal < lastMessageOrdinal || (working && lastSegment));
    const hasProgressNotes = body.some(progressNote);
    if (processTools.length === 0 && compactions.length === 0 && segmentRetries.length === 0
      && !hasSupersededDrafts && !hasProgressNotes) {
      return {
        user,
        retries: segmentRetries,
        process: [],
        response: body.filter(
          (item) => item.kind === "assistant_message" || item.toolCall?.toolName === "write_plan",
        ),
      };
    }
    const lastProcessToolOrdinal = Math.max(-Infinity, ...processTools.map((item) => item.ordinal));
    const inProcess = (item: Item) => item.kind !== "assistant_message" || item.ordinal <= lastProcessToolOrdinal
      || item.createdAt <= lastCompactionAt || supersededDraft(item) || progressNote(item);
    const process: ProcessEntry[] = body.filter((item) => item.toolCall?.toolName !== "write_plan" && inProcess(item))
      .map((item) => ({ kind: "item", item }));
    const stages: Array<Exclude<ProcessEntry, { kind: "item" }>> = [
      ...compactions.map((activity) => ({ kind: "compaction" as const, activity })),
      ...segmentRetries.map((activity) => ({ kind: "retry" as const, activity })),
    ].sort((a, b) => a.activity.startedAt - b.activity.startedAt || a.activity.eventId - b.activity.eventId);
    for (const entry of stages) {
      const at = process.findIndex((existing) => existing.kind === "item" && existing.item.createdAt > entry.activity.startedAt);
      process.splice(at === -1 ? process.length : at, 0, entry);
    }
    return {
      user,
      retries: segmentRetries,
      process,
      response: body.filter(
        (item) =>
          item.toolCall?.toolName === "write_plan" ||
          (item.kind === "assistant_message" && !inProcess(item)),
      ),
    };
  });
}

function activeRunPresentation(run: Run) {
  switch (run.status) {
    case "waiting_agents": return { label: t("等待子任务"), tone: "warning" as const };
    case "waiting_input": return { label: t("等待回答"), tone: "warning" as const };
    default: return undefined;
  }
}

function shellCommand(toolCall: ToolCall, args: Record<string, unknown>): string {
  return toolCall.displayCommand || stringField(args, "command") || stringArrayField(args, "argv").join(" ") || t("Shell 命令");
}

function shellSummary(status: Item["status"], command: string): string {
  const compact = command.replace(/\s+/g, " ").trim();
  const visible = compact.length > 96 ? `${compact.slice(0, 95)}…` : compact;
  if (status === "in_progress") return t("正在运行 {{visible}}", { visible });
  if (status === "completed") return t("已运行 {{visible}}", { visible });
  return `${statusLabel(status)} ${visible}`;
}

function isSubagentTool(name: string): boolean {
  return [
    "spawn_agent",
    "wait_agents",
    "list_agents",
    "stop_agent",
    "send_message",
    "followup_task",
  ].includes(name);
}

function isMemoryTool(name: string): boolean {
  return [
    "memory_search",
    "memory_read",
    "memory_edit",
  ].includes(name);
}

function formatMemorySearchTerms(args: Record<string, unknown>): string {
  const rawList = Array.isArray(args.queries)
    ? args.queries
    : Array.isArray(args.query)
      ? args.query
      : Array.isArray(args.keywords)
        ? args.keywords
        : undefined;

  if (rawList) {
    return rawList
      .filter((term): term is string => typeof term === "string" && Boolean(term.trim()))
      .map((term) => term.trim())
      .join("|");
  }

  const rawString = typeof args.query === "string"
    ? args.query
    : typeof args.queries === "string"
      ? args.queries
      : typeof args.pattern === "string"
        ? args.pattern
        : "";

  if (rawString.trim()) {
    if (rawString.includes("|")) {
      return rawString
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean)
        .join("|");
    }
    return rawString.trim();
  }

  return "";
}

function isSkillReadTool(name: string): boolean {
  return name === "skill_read" || name === "skill_read_resource";
}

function formatPermissionNames(args: Record<string, unknown>, data?: Record<string, unknown>): string {
  const perms = objectField(args, "permissions");
  const dataPerms = data ? objectField(data, "permissions") : {};
  const rawPerms = args.permissions || (data ? data.permissions : undefined);
  const items: string[] = [];

  const networkEnabled = [perms, args, dataPerms, data ?? {}].some(
    source => source.network === true || objectField(source, "network").enabled === true,
  );
  if (networkEnabled) {
    items.push(t("网络访问"));
  }

  const rawFs = Array.isArray(perms.fileSystem)
    ? perms.fileSystem
    : Array.isArray(perms.file_system)
      ? perms.file_system
      : Array.isArray(args.fileSystem)
        ? args.fileSystem
        : Array.isArray(args.file_system)
          ? args.file_system
          : Array.isArray(dataPerms.fileSystem)
            ? dataPerms.fileSystem
            : Array.isArray(dataPerms.file_system)
              ? dataPerms.file_system
              : data && Array.isArray(data.fileSystem)
                ? data.fileSystem
                : data && Array.isArray(data.file_system)
                  ? data.file_system
                  : undefined;

  if (rawFs) {
    const accessMap: Record<string, string> = {
      read: t("读取"),
      write: t("写入"),
      execute: t("执行"),
      deny: t("禁止访问"),
    };
    for (const entry of rawFs) {
      if (typeof entry === "string" && entry.trim()) {
        items.push(entry.trim());
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        const p = stringField(obj, "path").trim();
        const accessKey = stringField(obj, "access").trim();
        const access = accessMap[accessKey] ?? accessKey;
        if (access && p) {
          items.push(`${access} ${p}`);
        } else if (p) {
          items.push(p);
        } else if (access) {
          items.push(access);
        }
      }
    }
  }

  if (items.length === 0) {
    if (typeof rawPerms === "string" && rawPerms.trim()) {
      const trimmed = rawPerms.trim();
      items.push(trimmed === "network" ? t("网络访问") : trimmed);
    } else if (Array.isArray(rawPerms)) {
      for (const p of rawPerms) {
        if (typeof p === "string" && p.trim()) {
          items.push(p.trim() === "network" ? t("网络访问") : p.trim());
        }
      }
    } else if (typeof args.permission === "string" && args.permission.trim()) {
      const p = args.permission.trim();
      items.push(p === "network" ? t("网络访问") : p);
    } else if (data && typeof data.permission === "string" && data.permission.trim()) {
      const p = data.permission.trim();
      items.push(p === "network" ? t("网络访问") : p);
    } else if (typeof args.permissionName === "string" && args.permissionName.trim()) {
      items.push(args.permissionName.trim());
    } else if (typeof args.permission_name === "string" && args.permission_name.trim()) {
      items.push(args.permission_name.trim());
    } else if (data && typeof data.permissionName === "string" && data.permissionName.trim()) {
      items.push(data.permissionName.trim());
    } else if (data && typeof data.permission_name === "string" && data.permission_name.trim()) {
      items.push(data.permission_name.trim());
    }
  }

  return items.join(t("、"));
}

function extractSkillInfo(toolCall: ToolCall): { qualifiedId: string; name: string; description?: string | undefined } {
  const args = parseObject(toolCall.argumentsJson);
  const result = parseObject(toolCall.resultJson);
  const data = objectField(result, "data");
  const qualifiedId = stringField(args, "qualifiedId")
    || stringField(result, "qualifiedId")
    || stringField(data, "qualifiedId")
    || stringField(args, "name")
    || "";
  const rawName = stringField(args, "name") || stringField(args, "skillName") || "";
  const name = rawName || (qualifiedId.includes(":") ? qualifiedId.split(":").slice(1).join(":") : qualifiedId);
  const description = stringField(args, "description")
    || stringField(result, "description")
    || stringField(data, "description")
    || undefined;
  return { qualifiedId, name, description };
}

function extractSubagentInfo(
  toolCall: ToolCall,
  agents?: AgentSummary[],
): { id?: string; name?: string } {
  const args = parseObject(toolCall.argumentsJson);
  const result = parseObject(toolCall.resultJson);
  const data = objectField(result, "data");
  const agentObj = objectField(data, "agent") || objectField(result, "agent");

  let id = stringField(agentObj, "id")
    || stringField(args, "agentId")
    || stringField(args, "agent_id");

  let name = stringField(args, "taskName")
    || stringField(args, "task_name")
    || stringField(args, "name")
    || stringField(args, "agentName")
    || stringField(args, "agent_name")
    || stringField(agentObj, "taskName")
    || stringField(agentObj, "task_name");

  if (!id) {
    const agentIds = Array.isArray(args.agentIds)
      ? args.agentIds
      : Array.isArray(args.agent_ids)
        ? args.agent_ids
        : undefined;
    if (agentIds && agentIds.length === 1 && typeof agentIds[0] === "string") {
      id = agentIds[0];
    }
  }

  if (agents && agents.length > 0) {
    if (id && !name) {
      const match = agents.find((a) => a.id === id);
      if (match) name = match.taskName;
    } else if (name && !id) {
      const match = agents.find((a) => a.taskName === name);
      if (match) id = match.id;
    }
  }

  return { id, name };
}

function subagentActionLabel(
  toolName: string,
  status: Item["status"],
  isError: boolean,
  resultObj: Record<string, unknown>,
): string {
  const baseLabels: Record<string, string> = {
    spawn_agent: t("创建智能体"),
    wait_agents: t("等待智能体"),
    list_agents: t("查询智能体"),
    stop_agent: t("停止智能体"),
    send_message: t("发送智能体消息"),
    followup_task: t("追加智能体任务"),
  };
  const base = baseLabels[toolName] ?? toolName;
  if (isReconciliationGate(resultObj)) {
    return t("未执行：与尚未确认的操作冲突 {{base}}", { base });
  }
  if (isError && status !== "completed" && status !== "in_progress") {
    return `${statusLabel(status)} ${base}`;
  }
  const runningLabels: Record<string, string> = {
    spawn_agent: t("正在创建智能体"),
    wait_agents: t("正在等待智能体"),
    list_agents: t("正在查询智能体"),
    stop_agent: t("正在停止智能体"),
    send_message: t("正在发送智能体消息"),
    followup_task: t("正在追加智能体任务"),
  };
  return status === "in_progress" ? (runningLabels[toolName] ?? t("正在运行 {{toolName}}", { toolName })) : base;
}

const BROWSER_ACTIONS: Record<string, string> = {
  get browser_navigate() { return t("打开网页"); }, get browser_navigate_back() { return t("返回上一页"); }, get browser_snapshot() { return t("读取页面"); },
  get browser_take_screenshot() { return t("截图"); }, get browser_find() { return t("查找页面内容"); }, get browser_console_messages() { return t("读取控制台"); },
  get browser_network_requests() { return t("读取网络请求"); }, get browser_network_request() { return t("读取网络请求"); }, get browser_wait_for() { return t("等待页面"); },
  get browser_click() { return t("点击"); }, get browser_type() { return t("输入"); }, get browser_fill_form() { return t("填写表单"); }, get browser_select_option() { return t("选择"); },
  get browser_press_key() { return t("按键"); }, get browser_hover() { return t("悬停"); }, get browser_drag() { return t("拖动"); }, get browser_drop() { return t("放下"); },
  get browser_tabs() { return t("管理标签页"); }, get browser_handle_dialog() { return t("处理对话框"); }, get browser_resize() { return t("调整窗口"); },
  get browser_close() { return t("关闭页面"); }, get browser_file_upload() { return t("上传文件"); },
};

function urlHost(value: string): string {
  try { return new URL(value).host; } catch { return ""; }
}

function browserToolName(name: string): string | undefined {
  const match = /^mcp__browser__(browser_\w+)$/.exec(name);
  return match && BROWSER_ACTIONS[match[1]!] ? match[1] : undefined;
}

/** "点击 · 登录按钮 · example.com" for the bundled browser tools. */
function browserToolSummary(toolCall: ToolCall, status: Item["status"], tool: string): string {
  const args = parseObject(toolCall.argumentsJson);
  const result = parseObject(toolCall.resultJson);
  const action = BROWSER_ACTIONS[tool]!;
  let subject = stringField(args, "element");
  if (tool === "browser_navigate") {
    try { subject = new URL(stringField(args, "url")).host; } catch { subject = stringField(args, "url"); }
  } else if (tool === "browser_type") subject = subject || stringField(args, "text");
  else if (tool === "browser_press_key") subject = stringField(args, "key");
  else if (tool === "browser_wait_for") {
    subject = typeof args.time === "number" ? t("{{time}} 秒", { time: args.time }) : stringField(args, "text") || stringField(args, "textGone");
  }
  else if (tool === "browser_tabs") subject = { new: t("新建"), list: t("列出"), select: t("切换"), close: t("关闭") }[stringField(args, "action")] ?? "";
  else if (tool === "browser_file_upload") {
    const paths = Array.isArray(args.paths) ? args.paths.filter((value): value is string => typeof value === "string") : [];
    subject = paths.length ? paths.map(pathBasename).join(t("、")) : t("取消选择");
  }
  const host = tool === "browser_navigate" ? "" : browserPageHost(result);
  const label = [action, subject.slice(0, 60), host].filter(Boolean).join(" · ");
  if (status === "in_progress") return t("正在{{label}}", { label });
  return status === "completed" ? label : t("{{status}} {{action}}", { status: statusLabel(status), action: label });
}

function isMcpTool(toolCall: ToolCall): boolean {
  return toolCall.provenance?.kind === "mcp" || toolCall.toolName.startsWith("mcp__");
}

/** " · 9 处 · 3 个文件" for a finished text search; empty while it is still running or the result is stored elsewhere. */
function searchTextCountLabel(toolCall: ToolCall, result: Record<string, unknown>, data: Record<string, unknown>): string {
  if (result.code === "search_running" || data.truncationReason === "search_running") return "";
  const matches = searchTextMatches(data);
  if (matches.length === 0) return toolCall.resultHash || result.outcome !== "success" ? "" : t(" · 无匹配");
  const files = new Set(matches.map((match) => match.path)).size;
  return t(" · {{count}}{{value}} 处 · {{files}} 个文件", { count: matches.length, value: booleanField(data, "truncated") ? "+" : "", files });
}

function toolSummary(
  toolCall: ToolCall,
  status: Item["status"],
  agents?: AgentSummary[],
  mcpNames: ReadonlyMap<string, string> = new Map(),
  searchQueries: ReadonlyMap<string, SearchTextQuery> = NO_SEARCH_TEXT_QUERIES,
): string {
  if (isTeamTool(toolCall.toolName)) return teamToolSummary(toolCall, status);
  const browserTool = browserToolName(toolCall.toolName);
  if (browserTool) return browserToolSummary(toolCall, status, browserTool);
  if (isMcpTool(toolCall)) {
    const label = mcpToolTitle(toolCall, mcpNames, status);
    return status === "completed" || status === "in_progress" ? label : `${statusLabel(status)} ${label}`;
  }
  const args = parseObject(toolCall.argumentsJson);
  if (toolCall.toolName === "run_remote_shell") {
    const command = stringField(args, "command").trim().split("\n", 1)[0]?.slice(0, 96);
    return [statusLabel(status), t("SSH 命令"), command].filter(Boolean).join(" · ");
  }
  const taskName = stringField(args, "name") || stringField(objectField(args, "changes"), "name");
  const result = parseObject(toolCall.resultJson);
  const data = objectField(result, "data");
  const rawImagePath = stringField(args, "path") || stringField(args, "filePath") || stringField(data, "path");
  const imageFileName = rawImagePath ? pathBasename(rawImagePath) : "";
  const path = stringField(args, "path") || stringField(args, "filePath");
  let editRawPath = path;
  let patchFileCount = 0;
  if (!editRawPath && toolCall.toolName === "apply_patch") {
    const patchFiles = toolFilePaths(toolCall);
    patchFileCount = patchFiles.length;
    if (patchFiles.length === 1) {
      editRawPath = patchFiles[0]!;
    } else if (patchFiles.length === 0) {
      const patchText = stringField(args, "patch");
      if (patchText) {
        const parsed = parseMultiFileDiff(patchText);
        patchFileCount = parsed.length;
        if (parsed.length === 1 && parsed[0]?.filename) {
          editRawPath = parsed[0].filename;
        }
      }
    }
  }
  const editFileName = editRawPath ? pathBasename(editRawPath) : "";
  const query = stringField(args, "query") || stringField(args, "pattern") || stringField(data, "query");
  const running = status === "in_progress";
  const webHost = toolCall.toolName === "web_fetch" ? urlHost(stringField(args, "url")) : "";
  const webTitle = toolCall.toolName === "web_fetch" ? stringField(data, "title").trim() : "";
  const subagentInfo = isSubagentTool(toolCall.toolName)
    ? extractSubagentInfo(toolCall, agents)
    : undefined;
  const subagentName = subagentInfo?.name;
  const isMemory = isMemoryTool(toolCall.toolName);
  const memoryQuery = isMemory ? formatMemorySearchTerms(args) : "";
  const isSkillRead = isSkillReadTool(toolCall.toolName);
  const skillInfo = isSkillRead ? extractSkillInfo(toolCall) : undefined;
  const skillName = skillInfo?.name || "";
  const isPermissions = toolCall.toolName === "request_permissions";
  const permissionName = isPermissions ? formatPermissionNames(args, data) : "";
  const listPath = toolCall.toolName === "list_files" ? stringField(args, "path").trim() : "";
  const listPathLabel = listPath && listPath !== "." ? listPath : "";
  const readRangeLabel = toolCall.toolName === "read_file_range"
    ? formatLineRange(
      numberField(data, "startLine") ?? numberField(args, "startLine"),
      numberField(data, "endLine") ?? numberField(args, "endLine"),
    )
    : "";
  const readTarget = [path || t("文件", { context: "inline" }), readRangeLabel].filter(Boolean).join(" · ");
  const searchWaitStillRunning = toolCall.toolName === "search_text_wait"
    && (result.code === "search_running" || data.truncationReason === "search_running");
  const waitQuery = toolCall.toolName === "search_text_wait"
    ? searchTextQuery(toolCall, searchQueries)?.query ?? ""
    : "";
  const searchCounts = (toolCall.toolName === "search_text" || toolCall.toolName === "search_text_wait")
    && status === "completed"
    ? searchTextCountLabel(toolCall, result, data)
    : "";
  const goalStatus = toolCall.toolName === "update_goal" ? stringField(args, "status") : "";
  const goalDoneLabel = goalStatus === "complete"
    ? t("已声明目标完成")
    : goalStatus === "blocked"
    ? t("已声明目标受阻")
    : t("已更新目标状态");
  const goalBaseLabel = goalStatus === "complete"
    ? t("声明目标完成")
    : goalStatus === "blocked"
    ? t("声明目标受阻")
    : t("更新目标状态");

  const applyPatchLabel = patchFileCount > 1
    ? (running ? t("正在编辑 {{count}} 个文件", { count: patchFileCount }) : t("已编辑 {{count}} 个文件", { count: patchFileCount }))
    : (running ? t("正在编辑 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }) : t("已编辑 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }));

  const baseLabels: Record<string, string> = {
    automation: t("定时任务"),
    update_goal: goalBaseLabel,
    web_search: query ? t("搜索 {{query}}", { query }) : t("网页搜索"),
    web_fetch: webHost ? t("读取网页 {{webHost}}", { webHost }) : t("读取网页"),
    tool_search: query ? t("搜索工具 [{{query}}]", { query }) : t("搜索工具"),
    search_text_wait: waitQuery ? t("搜索 {{waitQuery}}", { waitQuery }) : t("等待搜索结果"),
    request_permissions: permissionName ? t("申请权限 {{permissionName}}", { permissionName }) : t("申请权限"),
    spawn_agent: subagentName ? t("创建智能体 · {{subagentName}}", { subagentName }) : t("创建智能体"),
    wait_agents: subagentName ? t("等待智能体 · {{subagentName}}", { subagentName }) : t("等待智能体"),
    list_agents: subagentName ? t("查询智能体 · {{subagentName}}", { subagentName }) : t("查询智能体"),
    stop_agent: subagentName ? t("停止智能体 · {{subagentName}}", { subagentName }) : t("停止智能体"),
    send_message: subagentName ? t("发送智能体消息 · {{subagentName}}", { subagentName }) : t("发送智能体消息"),
    followup_task: subagentName ? t("追加智能体任务 · {{subagentName}}", { subagentName }) : t("追加智能体任务"),
    view_image: imageFileName ? t("查看图像 · {{imageFileName}}", { imageFileName }) : t("查看图像"),
    memory_search: memoryQuery ? t("搜索记忆 \"{{memoryQuery}}\"", { memoryQuery }) : t("搜索记忆"),
    memory_read: t("读取记忆"),
    memory_edit: args.action === "delete" ? t("删除记忆") : t("保存记忆"),
    read_tool_output: t("查看工具输出"),
    search_history: query ? t("搜索会话历史 \"{{query}}\"", { query }) : t("搜索会话历史"),
    read_session: t("读取引用的会话"),
    list_files: listPathLabel ? t("列出 {{listPathLabel}}", { listPathLabel }) : t("列出文件"),
    read_file_range: readTarget,
    skill_read: skillName ? t("{{skillName}}技能 SKILL.md", { skillName }) : t("技能 SKILL.md"),
    skill_read_resource: skillName ? t("{{skillName}}技能包", { skillName }) : t("技能包"),
  };
  const targetLabel = isMemory
    ? baseLabels[toolCall.toolName]
    : isSkillRead
    ? baseLabels[toolCall.toolName]
    : ["web_search", "web_fetch", "tool_search", "search_text_wait", "request_permissions", "search_history", "list_files", "read_file_range", "update_goal"].includes(toolCall.toolName)
    ? baseLabels[toolCall.toolName]
    : (path || query || baseLabels[toolCall.toolName] || toolCall.toolName);
  if (isReconciliationGate(result)) {
    return t("未执行：与尚未确认的操作冲突 {{targetLabel}}", { targetLabel });
  }
  if (!running && status !== "completed") {
    return `${statusLabel(status)} ${targetLabel}`;
  }
  const labels: Record<string, string> = {
    list_files: running
      ? (listPathLabel ? t("正在列出 {{listPathLabel}}", { listPathLabel }) : t("正在列出文件"))
      : (listPathLabel ? t("已列出 {{listPathLabel}}", { listPathLabel }) : t("已列出文件")),
    read_file: running ? t("正在读取 {{path}}", { path: path || t("文件", { context: "inline" }) }) : t("已读取 {{path}}", { path: path || t("文件", { context: "inline" }) }),
    read_file_range: running ? t("正在读取 {{readTarget}}", { readTarget }) : t("已读取 {{readTarget}}", { readTarget }),
    view_image: running
      ? (imageFileName ? t("正在查看图像 · {{imageFileName}}", { imageFileName }) : t("正在查看图像"))
      : (imageFileName ? t("已查看图像 · {{imageFileName}}", { imageFileName }) : t("已查看图像")),
    search_text: running ? t("正在搜索 {{query}}", { query: query || t("文本") }) : t("已搜索 {{query}}{{searchCounts}}", { query: query || t("文本"), searchCounts }),
    search_text_wait: running
      ? (waitQuery ? t("正在搜索 {{waitQuery}}", { waitQuery }) : t("正在等待搜索结果"))
      : searchWaitStillRunning
      ? (waitQuery ? t("仍在搜索 {{waitQuery}}", { waitQuery }) : t("搜索仍在进行"))
      : waitQuery
      ? t("已搜索 {{waitQuery}}{{searchCounts}}", { waitQuery, searchCounts })
      : t("已获取搜索结果{{searchCounts}}", { searchCounts }),
    update_goal: running ? t("正在更新目标状态") : goalDoneLabel,
    web_search: running ? t("正在搜索 {{query}}", { query: query || t("网页") }) : t("已搜索 {{query}}", { query: query || t("网页") }),
    web_fetch: running ? t("正在读取 {{webHost}}", { webHost: webHost || t("网页") }) : t("已读取 {{webTitle}}", { webTitle: webTitle || webHost || t("网页") }),
    tool_search: running
      ? (query ? t("正在搜索工具 [{{query}}]", { query }) : t("正在搜索工具"))
      : (query ? t("已搜索工具 [{{query}}]", { query }) : t("已搜索工具")),
    write_file: running ? t("正在编辑 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }) : t("已编辑 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }),
    apply_patch: applyPatchLabel,
    delete_file: running ? t("正在删除 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }) : t("已删除 {{editFileName}}", { editFileName: editFileName || t("文件", { context: "inline" }) }),
    declare_outputs: running ? t("正在声明产物") : result.outcome === "success" ? t("已声明产物") : t("产物声明未完成"),
    read_tool_output: t("正在查看工具输出"),
    search_history: running
      ? (query ? t("正在搜索会话历史 \"{{query}}\"", { query }) : t("正在搜索会话历史"))
      : (query ? t("已搜索会话历史 \"{{query}}\"", { query }) : t("已搜索会话历史")),
    read_session: running ? t("正在读取引用的会话") : t("已读取引用的会话"),
    skill_read: running
      ? (skillName ? t("正在读取{{skillName}}技能 SKILL.md", { skillName }) : t("正在读取技能 SKILL.md"))
      : (skillName ? t("已读取{{skillName}}技能 SKILL.md", { skillName }) : t("已读取技能 SKILL.md")),
    skill_read_resource: running
      ? (skillName ? t("正在读取{{skillName}}技能包", { skillName }) : t("正在读取技能包"))
      : (skillName ? t("已读取{{skillName}}技能包", { skillName }) : t("已读取技能包")),
    memory_search: running
      ? (memoryQuery ? t("正在搜索记忆 \"{{memoryQuery}}\"", { memoryQuery }) : t("正在搜索记忆"))
      : (memoryQuery ? t("已搜索记忆 \"{{memoryQuery}}\"", { memoryQuery }) : t("已搜索记忆")),
    memory_read: running ? t("正在读取记忆") : t("已读取记忆"),
    memory_edit: args.action === "delete" ? (running ? t("正在删除记忆") : t("已删除记忆")) : (running ? t("正在保存记忆") : t("已保存记忆")),
    spawn_agent: running
      ? (subagentName ? t("正在创建智能体 · {{subagentName}}", { subagentName }) : t("正在创建智能体"))
      : (subagentName ? t("创建智能体 · {{subagentName}}", { subagentName }) : t("创建智能体")),
    wait_agents: running
      ? (subagentName ? t("正在等待智能体 · {{subagentName}}", { subagentName }) : t("正在等待智能体"))
      : (subagentName ? t("等待智能体 · {{subagentName}}", { subagentName }) : t("等待智能体")),
    list_agents: running
      ? (subagentName ? t("正在查询智能体 · {{subagentName}}", { subagentName }) : t("正在查询智能体"))
      : (subagentName ? t("查询智能体 · {{subagentName}}", { subagentName }) : t("查询智能体")),
    stop_agent: running
      ? (subagentName ? t("正在停止智能体 · {{subagentName}}", { subagentName }) : t("正在停止智能体"))
      : (subagentName ? t("停止智能体 · {{subagentName}}", { subagentName }) : t("停止智能体")),
    send_message: running
      ? (subagentName ? t("正在发送智能体消息 · {{subagentName}}", { subagentName }) : t("正在发送智能体消息"))
      : (subagentName ? t("发送智能体消息 · {{subagentName}}", { subagentName }) : t("发送智能体消息")),
    followup_task: running
      ? (subagentName ? t("正在追加智能体任务 · {{subagentName}}", { subagentName }) : t("正在追加智能体任务"))
      : (subagentName ? t("追加智能体任务 · {{subagentName}}", { subagentName }) : t("追加智能体任务")),
    automation: running
      ? (taskName ? t("正在配置定时任务 · {{taskName}}", { taskName }) : t("正在配置定时任务"))
      : (taskName ? t("定时任务 · {{taskName}}", { taskName }) : t("已运行定时任务")),
    request_permissions: running
      ? (permissionName ? t("正在申请权限 {{permissionName}}", { permissionName }) : t("正在申请权限"))
      : (permissionName ? t("已申请权限 {{permissionName}}", { permissionName }) : t("已申请权限")),
  };
  return labels[toolCall.toolName] ?? `${running ? t("正在运行") : t("已运行")} ${toolCall.toolName}`;
}

function FileReadIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2h5.5L13 5.5V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" />
      <path d="M9.5 2v3.5H13" />
      <path d="M6 8.5h4" />
      <path d="M6 11.5h3" />
    </svg>
  );
}

function FileListIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 2.5h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" />
      <path d="M5.5 6h5" />
      <path d="M5.5 8.5h5" />
      <path d="M5.5 11h3" />
    </svg>
  );
}

function FileWriteIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.5 2.5l3 3L5 14H2v-3L10.5 2.5z" />
      <path d="M9 4l3 3" />
    </svg>
  );
}

function FileDeleteIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 4h11" />
      <path d="M5.5 4V2.5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V4" />
      <path d="M4 4v9a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6.75" cy="6.75" r="4.25" />
      <path d="M10 10l3.75 3.75" />
    </svg>
  );
}

function DeclareOutputsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2L13.5 5L8 8L2.5 5Z" fill="currentColor" fillOpacity=".12" />
      <path d="M8 2L13.5 5V11L8 14L2.5 11V5Z" />
      <path d="M8 8V14" />
      <path d="M5.25 3.5L10.75 6.5" />
    </svg>
  );
}

function ShellIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 4.5L7 8l-3.5 3.5" />
      <path d="M8.5 11.5h4" />
    </svg>
  );
}

function McpIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2v3M10.5 2v3" />
      <path d="M3.5 5h9v3.5a4.5 4.5 0 0 1-9 0V5z" />
      <path d="M8 13v1.5" />
    </svg>
  );
}

function ImageIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="2" width="12" height="12" rx="2" />
      <circle cx="5.5" cy="5.5" r="1.25" />
      <path d="m14 11-3.2-3.2a1.4 1.4 0 0 0-1.8 0L3 13.8" />
    </svg>
  );
}

function WebSearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </svg>
  );
}

function ShieldQuestionIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </svg>
  );
}

function DefaultToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2L14 8L8 14L2 8Z" />
    </svg>
  );
}

function toolIcon(name: string, argumentsJson?: string, resultJson?: string): ReactNode {
  if (isTeamTool(name)) return teamToolIcon(name, argumentsJson, resultJson);
  if (name === "automation") return <AutomationsIcon />;
  if (name === "update_goal") return <GoalMarkIcon width={14} height={14} />;
  if (name === "web_search") return <WebSearchIcon />;
  if (name === "declare_outputs") return <DeclareOutputsIcon />;
  if (name === "request_permissions") return <ShieldQuestionIcon />;
  if (["run_shell", "run_remote_shell", "read_tool_output"].includes(name)) return <ShellIcon />;
  if (name === "list_files") return <FileListIcon />;
  if (["read_file", "read_file_range"].includes(name)) return <FileReadIcon />;
  if (name === "view_image") return <ImageIcon />;
  if (isMemoryTool(name)) return <MemoryIcon />;
  if (name === "search_history" || name === "read_session") return <ChatHistoryIcon />;
  if (["search_text", "search_text_wait", "tool_search"].includes(name)) return <SearchIcon />;
  if (["write_file", "apply_patch"].includes(name)) return <FileWriteIcon />;
  if (name === "delete_file") return <FileDeleteIcon />;
  if (["spawn_agent", "wait_agents", "list_agents", "stop_agent", "send_message", "followup_task"].includes(name)) {
    return <SubagentToolIcon />;
  }
  if (name.startsWith("skill_")) return <SkillIcon />;
  if (name === "web_fetch" || browserToolName(name)) return <GlobeIcon />;
  if (name.startsWith("mcp") || name.includes("__")) return <McpIcon />;
  return <DefaultToolIcon />;
}

function statusLabel(status: Item["status"]): string {
  return ({ in_progress: t("运行中"), completed: t("成功"), failed: t("失败"), declined: t("已拒绝"), canceled: t("已取消") } as const)[status];
}

function safeToolSummary(value: string | undefined, status: Item["status"]): string {
  const parsed = parseObject(value);
  if (isReconciliationGate(parsed)) return t("未执行：与尚未确认的操作冲突");
  return stringField(parsed, "summary") || stringField(parsed, "code") || statusLabel(status);
}

function toolCallFailed(item: Item, toolCall: ToolCall, result: Record<string, unknown>): boolean {
  const nonSuccessOutcome = typeof result.outcome === "string" && result.outcome !== "success";
  const unrecordedCodeFailure = !result.outcome
    && typeof result.code === "string"
    && result.code
    && result.code !== "ok"
    && !(toolCall.toolName === "request_permissions" && ["permission_granted", "already_granted"].includes(result.code));
  return Boolean(
    nonSuccessOutcome
    || unrecordedCodeFailure
    || item.status === "failed"
    || item.status === "declined"
    || item.status === "canceled"
    || toolCall.status === "failed"
    || toolCall.status === "canceled"
    || isReconciliationGate(result),
  );
}

function isReconciliationGate(result: Record<string, unknown>): boolean {
  const code = stringField(result, "code").toUpperCase();
  return code === "RECONCILIATION_REQUIRED" || code === "TOOL_RECONCILIATION_REQUIRED"
    || code.endsWith("_RECONCILIATION_REQUIRED");
}

function parseObject(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function objectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringField(source: Record<string, unknown>, key: string): string {
  return typeof source[key] === "string" ? source[key] : "";
}

function stringArrayField(source: Record<string, unknown>, key: string): string[] {
  return Array.isArray(source[key])
    ? source[key].filter((value): value is string => typeof value === "string")
    : [];
}

function booleanField(source: Record<string, unknown>, key: string): boolean {
  return source[key] === true;
}

function numberField(source: Record<string, unknown>, key: string): number | undefined {
  return typeof source[key] === "number" ? source[key] : undefined;
}

function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.floor(durationMs / 1_000));
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remaining}s` : `${remaining}s`;
}

function useCurrentTime(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live]);
  return now;
}

function pathBasename(p: string): string {
  return p.split(/[/\\]/).filter(Boolean).at(-1) ?? p;
}

function QuestionCircleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path
        d="M14.3726 8.00049C14.3726 4.48132 11.5196 1.6285 8.00049 1.62842C4.48127 1.62842 1.62842 4.48127 1.62842 8.00049C1.6285 11.5196 4.48132 14.3726 8.00049 14.3726C11.5196 14.3725 14.3725 11.5196 14.3726 8.00049ZM15.772 8.00049C15.7719 12.2928 12.2928 15.7719 8.00049 15.772C3.70812 15.772 0.22811 12.2928 0.228027 8.00049C0.228027 3.70807 3.70807 0.228027 8.00049 0.228027C12.2928 0.22811 15.772 3.70812 15.772 8.00049Z"
        fill="currentColor"
      />
      <path
        d="M7.06369 9.92245C7.06369 9.24781 7.23342 8.39641 7.91037 7.82675C8.32682 7.47633 8.87011 7.16969 9.14572 6.98105C9.47422 6.7562 9.62589 6.58962 9.69553 6.38828C9.80348 6.07588 9.7503 5.72497 9.54221 5.44882C9.34217 5.18345 8.95897 4.94003 8.32248 4.94003C6.85369 4.94006 6.25143 5.84986 6.25119 6.61679H4.8508C4.85104 5.02826 6.1298 3.53968 8.32248 3.53964C9.34633 3.53964 10.1659 3.95013 10.6604 4.60605C11.1465 5.25107 11.2796 6.08921 11.0178 6.84628C10.7986 7.47967 10.34 7.86026 9.93674 8.13632C9.48042 8.44865 9.1697 8.59682 8.81174 8.89804C8.59398 9.08128 8.46408 9.42776 8.46408 9.92245V10.0064H7.06369V9.92245Z"
        fill="currentColor"
      />
      <path
        d="M8.45126 10.7892V12.3556H7.05087V10.7892H8.45126Z"
        fill="currentColor"
      />
    </svg>
  );
}

function WaitingDotsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="5.5" r="1.3" />
      <circle cx="5" cy="10.5" r="1.3" />
      <circle cx="11" cy="5.5" r="1.3" />
      <circle cx="11" cy="10.5" r="1.3" />
    </svg>
  );
}

function RewindCheckpointIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 6.5H10a3.5 3.5 0 1 1 0 7H6" />
      <path d="M6 4 3.5 6.5 6 9" />
    </svg>
  );
}

function LightbulbIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2a4.5 4.5 0 0 0-3 7.8V11.5a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1V9.8A4.5 4.5 0 0 0 8 2z" />
      <path d="M6.5 14h3" />
    </svg>
  );
}
