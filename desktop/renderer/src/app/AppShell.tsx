import { PersonalPage } from "./PersonalPage.js";
import { PERSONAL, usePersonal } from "./usePersonal.js";
import { ProjectMutationRetry } from "./project-mutation-retry.js";
import type { ProjectRootInput } from "../../../shared/project-workspaces.generated.js";
import { ProjectEditorDialog } from "../components/ProjectEditorDialog.js";
import { AgentWorkspacePanel, useAgentState } from "../components/AgentPanel.js";
import { BackgroundTaskOpener, BackgroundTaskPanel, useBackgroundTasks } from "../components/BackgroundTasks.js";
import { ShellBackgroundMover } from "../components/background-task-opener.js";
import { EnvironmentPopover } from "../components/EnvironmentPopover.js";
import type { AgentSummary } from "../../../shared/collaboration.generated.js";
import { PlanPanel } from "../components/PlanPanel.js";
import type { RunPlanningOptions } from "../../../shared/planning.generated.js";
import type { PlanDocument } from "../../../shared/planning.generated.js";
import type { SettingsCategory } from "../components/settings/settings-types.js";
import { InputContextProvider, InputDropZone, type InputContextActions } from "../components/InputContext.js";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import type { ApprovalMode, ModelOption, Project, ResponseFeedbackValue, Run, Session, SessionCheckpoint, Item } from "../contracts.js";
import type { StructuredReviewFinding } from "../components/review-findings.js";
import { SettingsPage } from "../components/settings/SettingsPage.js";
import { showGlobalMemory } from "../components/settings/useMemoryLocation.js";
import { ExecutionFeed } from "../components/ExecutionFeed.js";
import { WelcomeMessage } from "../components/WelcomeMessage.js";
import { BrowserGrantIndicator } from "../components/BrowserGrantIndicator.js";
import { ChatSearch } from "../components/ChatSearch.js";
import type { SearchHit } from "../../../shared/search.js";
import { SessionSidebar } from "../components/SessionSidebar.js";
import { AutomationPage } from "../components/automations/AutomationPage.js";
import { Button } from "../components/Button.js";
import { DropdownMenu } from "../components/DropdownMenu.js";
import { EditIcon, TrashIcon } from "../components/MenuIcons.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { ForkConversationDialog } from "../components/ForkConversationDialog.js";
import { CreateBranchDialog } from "../components/CreateBranchDialog.js";
import { HandoffDialog } from "../components/HandoffDialog.js";
import { ProjectPicker } from "../components/ProjectPicker.js";
import { CreateProjectDialog } from "../components/CreateProjectDialog.js";
import type { RemoteConnectionTarget } from "../../../shared/remote-connections.js";
import { ComposerSlot } from "../components/ComposerSlot.js";
import { Composer, type ComposerWorkMode } from "../components/Composer.js";
import { SessionCanvas } from "../components/SessionCanvas.js";
import { QueuedMessages } from "../components/QueuedMessages.js";
import { GoalPanel } from "../components/goals/GoalPanel.js";
import { TodoTray } from "../components/todos/TodoTray.js";
import { todoTrayModel } from "../todo-progress.js";
import { useGoal } from "../components/goals/useGoal.js";
import { useTeam } from "../components/teams/useTeam.js";
import { TeamPanel } from "../components/teams/TeamPanel.js";
import { TeamRoster } from "../components/teams/TeamRoster.js";
import { TextReviewPanel } from "../components/TextReviewPanel.js";
import { GitChangesPanel } from "../components/GitChangesPanel.js";
import { GitWorkflowControls } from "../components/GitWorkflowControls.js";
import {
  WorkspaceExplorer,
  type WorkspaceFileOpenRequest,
} from "../components/WorkspaceExplorer.js";
import { ArtifactProvider, artifactPath, type WorkspaceFilePosition } from "../components/ArtifactContext.js";
import { BrowserPanel, getBrowserTabTitle } from "../components/BrowserPanel.js";
import {
  WorkspaceDock,
  WorkspaceDockToggle,
  type WorkspaceTab,
  type WorkspaceToolKind,
} from "../components/WorkspaceDock.js";
import type { RuntimeLifecycleState } from "./useRuntimeLifecycle.js";
import { useSessionController } from "./useSessionController.js";
import { useSidebarPins } from "./useSidebarPins.js";
import { GitCommitJobsContext, useGitCommitJobs } from "./useGitCommitJobs.js";
import { useStableHandlers } from "./useStableHandlers.js";
import { useRunController } from "./useRunController.js";
import { useApprovalController } from "./useApprovalController.js";
import { usePlanningState } from "./usePlanningState.js";
import { useModelController } from "./useModelController.js";
import { loadRunDefaults, saveRunDefaults } from "./run-defaults.js";
import { useResponseActionController } from "./useResponseActionController.js";
import { useContextUsageController } from "./useContextUsageController.js";
import { resolveSessionRun } from "./session-model-resolver.js";
import { useExtensionController } from "./useExtensionController.js";
import { McpPluginNamesContext } from "../components/McpToolDetails.js";
import { useGitReviewController } from "./useGitReviewController.js";
import { gitWorkspaceClient } from "./git-workspace-client.js";
import { useDraftGit } from "./useDraftGit.js";
import { applyThinking, clearThinking, type LiveThinkingMap } from "../live-thinking.js";
import {
  applyApprovalReviewProgress,
  clearApprovalReview,
  type LiveApprovalReviewMap,
} from "../live-approval-review.js";
import { applyNotifications, applyQueuedRunChange, isQueuedMessage, runtimeBusinessCode, userFacingError } from "../session-state.js";
import type { RuntimeNotification } from "../contracts.js";
import { IPC } from "../../../shared/ipc-channels.js";
import { NavigationControls } from "../components/NavigationControls.js";
import { useNavigationHistory } from "./useNavigationHistory.js";
import {
  mergeOutputArtifacts,
  useCompleteSessionItems,
} from "../components/TurnResults.js";
import { disposeSessionTerminals, disposeTerminal } from "../components/terminal-shell-preference.js";
import { ToastContainer, type ToastItem, type ToastType } from "../components/ToastContainer.js";
import { AppUpdateIndicator } from "../components/AppUpdateIndicator.js";
import { memoryTidyPrompt } from "../memory-tidy.js";
import { isPathWithinRoot, joinWorkspacePath, pathBasename } from "../platform.js";
import { t, getLanguage } from "../../../shared/i18n/index.js";
import { withElements } from "../i18n.js";

interface AppShellProps {
  runtime: RuntimeLifecycleState;
}

type CreateBranchMode = "local" | "worktree";

const SIDEBAR_OPEN_KEY = "eidos.sidebarOpen";
const SIDEBAR_WIDTH_KEY = "eidos.sidebarWidth";
const SIDEBAR_DEFAULT_WIDTH = 280;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 440;
const LAST_ACTIVE_SESSION_KEY = "eidos.lastActiveSessionId";

function loadSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_OPEN_KEY);
    return raw !== null ? raw === "true" : true;
  } catch {
    return true;
  }
}

function loadSidebarWidth(): number | undefined {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (raw === null) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.round(parsed);
  } catch {
    return undefined;
  }
}

const DOCK_MIN_WIDTH = 20 * 16;
const MAIN_MIN_WIDTH = 16 * 16;
// Body width below which the side-by-side dock auto-collapses to protect the
// session column (composer project/mode/branch row) from horizontal squeezing.
const DOCK_AUTO_COLLAPSE_BODY_WIDTH = 40 * 16;
const EMPTY_MODELS: ModelOption[] = [];
const EMPTY_AGENTS: AgentSummary[] = [];
const EMPTY_ITEMS: Item[] = [];
const EMPTY_RUNS: Run[] = [];
const ENDED_RUN_STATUSES = new Set<Run["status"]>(["stopped", "succeeded", "failed", "canceled", "interrupted"]);

interface SessionDockState {
  openTabs: WorkspaceTab[];
  activeTabId: string | undefined;
  dockOpen: boolean;
  dockExpanded: boolean;
}

const DEFAULT_SESSION_DOCK_STATE: SessionDockState = {
  openTabs: [],
  activeTabId: undefined,
  dockOpen: false,
  dockExpanded: false,
};

const TerminalPanel = lazy(() => import("../components/TerminalPanel.js").then((module) => ({
  default: module.TerminalPanel,
})));

/**
 * AppShell wires together domain controllers and renders the main layout.
 *
 * Responsibilities:
 * - Page layout and view switching
 * - Subscription to IPC notifications
 * - Keyboard shortcut dispatch from Main process menu
 * - Coordination between domain hooks
 *
 * Each domain hook owns its own state; AppShell only coordinates.
 */
export function AppShell({ runtime }: AppShellProps) {
  const { status: runtimeStatus, presentation: runtimePresentation, isStorageReady } = runtime;

  // Domain controllers
  const [sessionState, sessionActions] = useSessionController();
  const sidebarPins = useSidebarPins(isStorageReady && runtimeStatus.state === "ready");
  const activeSnapshot = sessionState.snapshot ?? sessionState.draft;
  const [runState, runActions] = useRunController(activeSnapshot, isStorageReady);
  const [approvalState, approvalActions] = useApprovalController();
  const [runDefaults, setRunDefaults] = useState(loadRunDefaults);
  const [modelState, modelActions] = useModelController();
  const [extensionState, extensionActions] = useExtensionController();
  const [gitReviewState, gitReviewActions] = useGitReviewController({
    ready: runtimeStatus.state === "ready" && isStorageReady,
    session: sessionState.snapshot?.session,
  });
  const draftGit = useDraftGit(sessionState.snapshot ? undefined : sessionState.draft?.session,
    runtimeStatus.state === "ready" && isStorageReady);
  const draftGitContext = draftGit.view?.context;
  const draftGitRevision = draftGitContext
    ? JSON.stringify([draftGitContext.currentBranch, draftGitContext.head, draftGit.switchCompleted])
    : undefined;
  const draftId = sessionState.draft?.session.id;
  const draftGitReferenceSource = useRef<{ draftId: string | undefined; revision: string | undefined }>({ draftId, revision: undefined });
  const [olderWorkspaceReferences, setOlderWorkspaceReferences] = useState<readonly string[]>([]);
  const workspaceReferenceIds = useMemo(() => runState.references
    .filter((reference) => reference.kind === "file" || reference.kind === "directory")
    .map((reference) => reference.id), [runState.references]);
  useEffect(() => {
    const previous = draftGitReferenceSource.current;
    if (previous.draftId !== draftId) {
      setOlderWorkspaceReferences([]);
      draftGitReferenceSource.current = { draftId, revision: draftGitRevision };
    } else if (draftGitRevision && previous.revision !== draftGitRevision) {
      if (previous.revision && workspaceReferenceIds.length) {
        setOlderWorkspaceReferences((ids) => [...new Set([...ids, ...workspaceReferenceIds])]);
      }
      draftGitReferenceSource.current = { draftId, revision: draftGitRevision };
    }
  }, [draftGitRevision, draftId, workspaceReferenceIds]);
  const [responseActionState, responseActionActions] = useResponseActionController(
    sessionState.snapshot?.session.id,
  );
  const latestRun = sessionState.snapshot?.runs.filter((run) => !run.inherited).at(-1);
  // Live-only reasoning summaries: not part of the snapshot, dropped when the Run ends.
  const [liveThinking, setLiveThinking] = useState<LiveThinkingMap>({});
  const [liveApprovalReview, setLiveApprovalReview] = useState<LiveApprovalReviewMap>({});
  const endedThinkingRuns = useRef(new Set<string>());
  const [forkSelection, setForkSelection] = useState<{ session: Session; item: Item } | null>(null);
  const [forkTarget, setForkTarget] = useState<"same_workspace" | "new_worktree">("same_workspace");
  const sessionConfigRun = resolveSessionRun(sessionState.snapshot?.runs.filter((run) => !run.inherited) ?? []);
  const [approvalModes, setApprovalModes] = useState<Record<string, {
    mode: ApprovalMode;
    remoteConnectionId?: string;
  }>>({});
  const approvalSessionId = sessionState.draft && !sessionState.snapshot?.runs.length
    ? sessionState.draft.session.id
    : activeSnapshot?.session.id;
  const sessionApprovalMode = sessionConfigRun
    ? sessionConfigRun.approvalMode ?? "manual"
    // New users start with model review; manual approval stays one click away.
    : runDefaults.approvalMode ?? "auto_review";
  const goals = useGoal(sessionState.snapshot?.session.id, runtimeStatus.state === "ready" && isStorageReady);
  const teams = useTeam(sessionState.snapshot?.session.id, runtimeStatus.state === "ready" && isStorageReady);
  // A Session holds one open team; team mode only starts one.
  const teamAvailable = !teams.team && !teams.proposal;
  const [teamMember, setTeamMember] = useState<string>();
  const [workModes, setWorkModes] = useState<Record<string, ComposerWorkMode>>({});
  const latestUserRun = sessionState.snapshot?.runs.filter((run) => !run.inherited && !run.automationOrigin && !run.teamOrigin
    && (!run.goalOrigin || run.goalOrigin.trigger === "user_input")).at(-1);
  const selectedWorkMode = (approvalSessionId ? workModes[approvalSessionId] : undefined)
    ?? (goals.view.goal?.status === "active" ? "goal" : latestUserRun?.workMode ?? "execute");
  const workMode = selectedWorkMode === "team" && !teamAvailable ? "execute" : selectedWorkMode;
  const previousGoalStatus = useRef<{ id: string; status: string } | undefined>(undefined);
  useEffect(() => {
    const goal = goals.view.goal;
    if (!goal) return;
    // Any settled goal leaves goal mode, so a follow-up message stays an
    // ordinary Run instead of silently starting a new autonomous goal.
    if (previousGoalStatus.current?.id === goal.id && previousGoalStatus.current.status === "active"
        && goal.status !== "active") {
      setWorkModes((previous) => previous[goal.sessionId] === "goal" ? { ...previous, [goal.sessionId]: "execute" } : previous);
    }
    previousGoalStatus.current = { id: goal.id, status: goal.status };
  }, [goals.view.goal]);
  const contextRun = runState.activeRun ?? latestRun;
  const contextRunId = contextRun?.id;
  const [contextUsageState, contextUsageActions] = useContextUsageController({
    ready: runtimeStatus.state === "ready" && isStorageReady,
    sessionId: sessionState.snapshot?.session.id,
    modelId: contextRun?.modelId,
    runId: contextRunId,
  });
  const handleContextUsageNotification = contextUsageActions.handleNotification;

  const planning = usePlanningState(
    sessionState.snapshot?.session.id,
    runtimeStatus.state === "ready" && isStorageReady,
  );
  const agents = useAgentState(
    sessionState.snapshot?.session.id,
    runtimeStatus.state === "ready" && isStorageReady,
  );
  const backgroundTasks = useBackgroundTasks(
    sessionState.snapshot?.session.id,
    runtimeStatus.state === "ready" && isStorageReady,
  );
  const [backgroundTaskId, setBackgroundTaskId] = useState<string>();

  // UI-only state (not domain state)
  const searchSelection = useRef(0);
  const [searchMode, setSearchMode] = useState<"global" | "session">();
  const [searchTarget, setSearchTarget] = useState<{ itemId: string; query: string; occurrence: number; revision: number }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [startingDraftId, setStartingDraftId] = useState<string>();
  const [remoteConnections, setRemoteConnections] = useState<RemoteConnectionTarget[]>([]);
  const [draftRemoteSelection, setDraftRemoteSelection] = useState<{ draftId: string; target: RemoteConnectionTarget }>();
  const remoteDraftId = !sessionState.snapshot && sessionState.draft?.session.projectless
    ? sessionState.draft.session.id : undefined;
  const draftRemoteTarget = draftRemoteSelection?.draftId === remoteDraftId ? draftRemoteSelection?.target : undefined;
  const remoteApprovalTarget = draftRemoteTarget ?? sessionState.snapshot?.session.remoteConnection;
  const approvalChoice = approvalSessionId ? approvalModes[approvalSessionId] : undefined;
  const scopedMode = approvalChoice?.remoteConnectionId === remoteApprovalTarget?.id ? approvalChoice?.mode : undefined;
  const approvalMode = scopedMode
    ?? (remoteApprovalTarget && sessionApprovalMode === "full_access" ? "auto_review" : sessionApprovalMode);
  const remoteFullAccessConnectionId = approvalMode === "full_access" ? remoteApprovalTarget?.id : undefined;
  useEffect(() => {
    if (!remoteDraftId || settingsOpen || !isStorageReady || runtimeStatus.state !== "ready") return;
    let ignore = false;
    async function refreshRemoteConnections() {
      try {
        const { connections } = await window.eidosRuntime.listRemoteConnections();
        if (!ignore) setRemoteConnections(connections);
      } catch {
        // The settings page has the retry and error details for loading connections.
      }
    }
    void refreshRemoteConnections();
    return () => { ignore = true; };
  }, [remoteDraftId, settingsOpen, isStorageReady, runtimeStatus.state]);
  const [automationDetailId, setAutomationDetailId] = useState<string | undefined>();
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory>("model");
  const [renamingSessionId, setRenamingSessionId] = useState<string | undefined>(undefined);
  const [titleDraft, setTitleDraft] = useState("");
  const [sessionToDelete, setSessionToDelete] = useState<Session | undefined>(undefined);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [projectToEdit, setProjectToEdit] = useState<Project>();
  const [projectEditBusy, setProjectEditBusy] = useState(false);
  const [projectEditError, setProjectEditError] = useState<string>();
  const projectEditorGeneration = useRef(0);
  const [projectToDelete, setProjectToDelete] = useState<Project | undefined>(undefined);
  const [projectDeleteBusy, setProjectDeleteBusy] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [createProjectFolder, setCreateProjectFolder] = useState<string | undefined>(undefined);
  const [createProjectBusy, setCreateProjectBusy] = useState(false);
  const [createProjectError, setCreateProjectError] = useState<string | undefined>(undefined);
  const [createBranchSessionId, setCreateBranchSessionId] = useState<string | undefined>(undefined);
  const [createBranchMode, setCreateBranchMode] = useState<CreateBranchMode>("worktree");
  const [handoffSessionId, setHandoffSessionId] = useState<string | undefined>(undefined);
  const [checkpoints, setCheckpoints] = useState<SessionCheckpoint[]>([]);
  const [checkpointToRewind, setCheckpointToRewind] = useState<SessionCheckpoint | undefined>(undefined);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(loadSidebarOpen);
  const [sidebarWidth, setSidebarWidth] = useState<number | undefined>(loadSidebarWidth);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [browserRequest, setBrowserRequest] = useState<{ browserId: string; url: string; id: number }>();
  const [reviewRequest, setReviewRequest] = useState<{
    runId: string;
    path?: string;
    itemId?: string;
    requestId: number;
  }>();
  const dockSessionKey = activeSnapshot?.session.id ?? "__none__";
  const [dockBySession, setDockBySession] = useState<Record<string, SessionDockState>>({});
  const sessionDock = dockBySession[dockSessionKey] ?? DEFAULT_SESSION_DOCK_STATE;
  const { openTabs, activeTabId, dockOpen, dockExpanded } = sessionDock;
  const dockSeqBySessionRef = useRef<Record<string, { terminal: number; browser: number }>>({});

  const updateSessionDock = useCallback((
    sessionKey: string,
    updater: (previous: SessionDockState) => SessionDockState,
  ) => {
    setDockBySession((prev) => {
      const current = prev[sessionKey] ?? DEFAULT_SESSION_DOCK_STATE;
      const next = updater(current);
      if (next === current) return prev;
      return { ...prev, [sessionKey]: next };
    });
  }, []);

  const setOpenTabs = useCallback((
    updater: WorkspaceTab[] | ((previous: WorkspaceTab[]) => WorkspaceTab[]),
  ) => {
    updateSessionDock(dockSessionKey, (previous) => {
      const nextTabs = typeof updater === "function" ? updater(previous.openTabs) : updater;
      return nextTabs === previous.openTabs ? previous : { ...previous, openTabs: nextTabs };
    });
  }, [dockSessionKey, updateSessionDock]);

  const setActiveTabId = useCallback((
    value: string | undefined | ((previous: string | undefined) => string | undefined),
  ) => {
    updateSessionDock(dockSessionKey, (previous) => {
      const nextId = typeof value === "function" ? value(previous.activeTabId) : value;
      return nextId === previous.activeTabId ? previous : { ...previous, activeTabId: nextId };
    });
  }, [dockSessionKey, updateSessionDock]);

  const setDockOpen = useCallback((
    value: boolean | ((previous: boolean) => boolean),
  ) => {
    updateSessionDock(dockSessionKey, (previous) => {
      const nextOpen = typeof value === "function" ? value(previous.dockOpen) : value;
      return nextOpen === previous.dockOpen ? previous : { ...previous, dockOpen: nextOpen };
    });
  }, [dockSessionKey, updateSessionDock]);

  const setDockExpanded = useCallback((
    value: boolean | ((previous: boolean) => boolean),
  ) => {
    updateSessionDock(dockSessionKey, (previous) => {
      const nextExpanded = typeof value === "function" ? value(previous.dockExpanded) : value;
      return nextExpanded === previous.dockExpanded ? previous : { ...previous, dockExpanded: nextExpanded };
    });
  }, [dockSessionKey, updateSessionDock]);

  const [dockRetained, setDockRetained] = useState(false);
  useEffect(() => {
    if (dockOpen) { setDockRetained(true); return; }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setDockRetained(false); return; }
    const timer = window.setTimeout(() => setDockRetained(false), 280);
    return () => window.clearTimeout(timer);
  }, [dockOpen]);
  const [dockWidth, setDockWidth] = useState<number>();
  const wasNarrowRef = useRef(false);
  // Auto-collapse the side-by-side dock when the workspace body becomes too
  // narrow. Only triggers on the wide -> narrow transition so a user can still
  // manually reopen the dock while narrow without it snapping shut on every
  // resize event. Expanded (fullscreen) dock is left alone.
  useEffect(() => {
    const checkNarrow = () => {
      const measured = workspaceBodyRef.current?.getBoundingClientRect().width ?? 0;
      // jsdom / unlaid-out state reports 0; fall back to window width so tests
      // and first paint don't falsely count as narrow.
      const bodyWidth = measured > 0 ? measured : window.innerWidth;
      if (bodyWidth <= 0) return;
      const narrow = bodyWidth < DOCK_AUTO_COLLAPSE_BODY_WIDTH;
      const wasNarrow = wasNarrowRef.current;
      wasNarrowRef.current = narrow;
      if (narrow && !wasNarrow && dockOpen && !dockExpanded) {
        setDockOpen(false);
        setDockExpanded(false);
      }
    };
    checkNarrow();
    window.addEventListener("resize", checkNarrow);
    const body = workspaceBodyRef.current;
    const observer = typeof ResizeObserver !== "undefined" && body
      ? new ResizeObserver(checkNarrow)
      : undefined;
    if (body && observer) observer.observe(body);
    return () => {
      window.removeEventListener("resize", checkNarrow);
      observer?.disconnect();
    };
  }, [dockOpen, dockExpanded]);

  // Lock layout containers and window scroll so that no ancestor scrollIntoView or gesture can displace the desktop viewport.
  useEffect(() => {
    const layoutClasses = [
      "workbench",
      "workspace",
      "workspace-body",
      "workspace-main-column",
      "workspace-drawer",
      "workspace-dock",
      "workspace-dock__body",
    ];

    const enforceNoLayoutScroll = (event?: Event) => {
      // If user is currently typing in any input or textarea or inside composer, never reset
      if (
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement?.closest(".composer")
      ) {
        return;
      }

      const target = event?.target;
      // Never interfere with legitimate scrolling in content/input elements (textarea, input, composer, feed, code preview, file tree, terminal)
      if (target instanceof Element && (
        target.tagName === "TEXTAREA" ||
        target.tagName === "INPUT" ||
        target.closest(".composer") ||
        target.closest(".feed") ||
        target.closest(".workspace-preview-pane") ||
        target.closest(".workspace-tree-scroll") ||
        target.closest(".terminal-body")
      )) {
        return;
      }

      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
      if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
      if (document.documentElement.scrollLeft !== 0) document.documentElement.scrollLeft = 0;
      if (document.body && document.body.scrollTop !== 0) document.body.scrollTop = 0;
      if (document.body && document.body.scrollLeft !== 0) document.body.scrollLeft = 0;

      if (target instanceof HTMLElement) {
        if (target.id === "root" || layoutClasses.some((cls) => target.classList.contains(cls))) {
          if (target.scrollTop !== 0) target.scrollTop = 0;
          if (target.scrollLeft !== 0) target.scrollLeft = 0;
        }
      }
    };

    enforceNoLayoutScroll();
    window.addEventListener("scroll", enforceNoLayoutScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", enforceNoLayoutScroll);
    };
  }, []);
  const [environmentPopoverOpen, setEnvironmentPopoverOpen] = useState(false);
  const [workflowOpenRequest, setWorkflowOpenRequest] = useState(0);
  const [explorerOpenRequest, setExplorerOpenRequest] = useState<WorkspaceFileOpenRequest | undefined>(undefined);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const workbenchRef = useRef<HTMLElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const workspaceBodyRef = useRef<HTMLDivElement>(null);
  const environmentPopoverRef = useRef<HTMLDetailsElement>(null);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
  } | undefined>(undefined);
  const dockResizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | undefined>(undefined);
  const fileOpenSequenceRef = useRef(0);
  const modelSessionInitializedRef = useRef<string | undefined>(undefined);
  const getDialogFallbackFocus = useCallback((): HTMLElement | null => {
    const composer = composerRef.current;
    return composer?.isConnected && !composer.disabled && composer.getAttribute("aria-disabled") !== "true"
      ? composer
      : workspaceRef.current;
  }, []);

  const topError = sessionState.error ?? sidebarPins.error ?? runState.error;
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    sessionActions.setError(undefined);
    sidebarPins.clearError();
    gitReviewActions.clearError();
    responseActionActions.clearError();
    const activeSessionId = activeSnapshot?.session.id;
    if (activeSessionId) {
      runActions.clearError(activeSessionId);
    } else {
      runActions.clearError();
    }
  }, [sessionActions, runActions, activeSnapshot?.session.id, sidebarPins.clearError, gitReviewActions.clearError, responseActionActions.clearError]);

  const showToast = useCallback((message: string, type: ToastType = "info", duration?: number) => {
    const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [
      ...prev.filter((t) => t.message !== message),
      {
        id,
        message,
        type,
        ...(duration !== undefined ? { duration } : {}),
      },
    ]);
  }, []);
  const gitCommitJobs = useGitCommitJobs(showToast);

  const previousTopErrorRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (topError && topError !== previousTopErrorRef.current) {
      const id = `error-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [
        ...prev.filter((t) => t.type !== "error"),
        {
          id,
          message: topError,
          type: "error",
          duration: 5000,
        },
      ]);
    } else if (!topError && previousTopErrorRef.current) {
      setToasts((prev) => prev.filter((t) => t.type !== "error"));
    }
    previousTopErrorRef.current = topError;
  }, [topError]);

  useEffect(() => {
    if (responseActionState.error) {
      showToast(responseActionState.error, "error");
    }
  }, [responseActionState.error, showToast]);

  const previousWarningRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const warningDesc = runtimePresentation.tone === "warning" ? runtimePresentation.description : undefined;
    if (warningDesc && warningDesc !== previousWarningRef.current) {
      const id = `runtime-warning-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [
        ...prev.filter((t) => !t.id.startsWith("runtime-warning-")),
        {
          id,
          message: warningDesc,
          type: "warning",
          duration: 6000,
        },
      ]);
    } else if (!warningDesc && previousWarningRef.current) {
      setToasts((prev) => prev.filter((t) => !t.id.startsWith("runtime-warning-")));
    }
    previousWarningRef.current = warningDesc;
  }, [runtimePresentation.tone, runtimePresentation.description]);

  const prevRuntimeStateRef = useRef(runtimeStatus.state);
  const restoredLastSessionRef = useRef(false);

  useEffect(() => {
    const activeId = sessionState.snapshot?.session.id;
    if (!activeId) return;
    try {
      window.localStorage.setItem(LAST_ACTIVE_SESSION_KEY, activeId);
    } catch {
      // Ignore storage access failures.
    }
  }, [sessionState.snapshot?.session.id]);

  useEffect(() => {
    // Restoring the last Session is a startup step only. Once the user is in a
    // Session, a later "new conversation" must not be pulled back to it.
    if (sessionState.snapshot) {
      restoredLastSessionRef.current = true;
      return;
    }
    if (
      restoredLastSessionRef.current
      || runtimeStatus.state !== "ready"
      || !isStorageReady
      || sessionState.navigationSessionId
      || sessionState.pending.selectingSessionId
      || sessionState.sessions.length === 0
    ) {
      return;
    }
    restoredLastSessionRef.current = true;
    let savedId: string | null = null;
    try {
      savedId = window.localStorage.getItem(LAST_ACTIVE_SESSION_KEY);
    } catch {
      return;
    }
    if (!savedId) return;
    const matched = sessionState.sessions.find((item) => item.id === savedId);
    if (matched && !runState.input.trim()) {
      void sessionActions.selectSession(matched);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    runtimeStatus.state,
    isStorageReady,
    sessionState.snapshot,
    sessionState.navigationSessionId,
    sessionState.pending.selectingSessionId,
    sessionState.sessions,
  ]);

  useEffect(() => {
    const previousState = prevRuntimeStateRef.current;
    prevRuntimeStateRef.current = runtimeStatus.state;
    if (
      previousState !== "ready"
      && runtimeStatus.state === "ready"
      && runtimeStatus.storageHealth.state === "ready"
      && sessionState.snapshot
    ) {
      void sessionActions.selectSession(sessionState.snapshot.session);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeStatus.state, runtimeStatus.state === "ready" ? runtimeStatus.storageHealth.state : null]);

  // -----------------------------------------------------------------------
  // Bootstrap: load sessions, model, approvals independently
  // -----------------------------------------------------------------------
  useEffect(() => {
    if (runtimeStatus.state !== "ready" || runtimeStatus.storageHealth.state !== "ready") return;
    if (!sessionState.snapshot && !sessionState.draft && !sessionState.navigationSessionId) {
      sessionActions.startDraft(null);
    }
    void Promise.allSettled([
      sessionActions.loadProjects(),
      sessionActions.loadSessions(),
      modelActions.load(undefined, runDefaults.modelId),
      approvalActions.loadPending(),
    ]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeStatus.state, runtimeStatus.state === "ready" ? runtimeStatus.storageHealth.state : null]);

  useEffect(() => {
    const snapshot = sessionState.snapshot;
    const draft = sessionState.draft;
    if (!modelState.list) return;
    if (draft && !snapshot?.runs.length) {
      if (modelSessionInitializedRef.current === draft.session.id) return;
      modelSessionInitializedRef.current = draft.session.id;
      modelActions.initialize(modelState.list, undefined, runDefaults.modelId);
      return;
    }
    if (!snapshot) return;
    if (modelSessionInitializedRef.current === snapshot.session.id) return;
    modelSessionInitializedRef.current = snapshot.session.id;
    modelActions.initialize(
      modelState.list,
      resolveSessionRun(snapshot.runs)?.modelId,
      runDefaults.modelId,
    );
  }, [
    modelState.list,
    sessionState.snapshot?.session.id,
    sessionState.snapshot?.runs.length,
    sessionState.draft?.session.id,
    runDefaults.modelId,
  ]);

  useEffect(() => {
    const sessionId = sessionState.snapshot?.session.id;
    if (!sessionId || runtimeStatus.state !== "ready" || !isStorageReady) return;
    void responseActionActions.load(sessionId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionState.snapshot?.session.id, runtimeStatus.state, isStorageReady]);

  useEffect(() => {
    setTeamMember(undefined);
    setBrowserRequest(undefined);
    setDockRetained(dockOpen);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionState.snapshot?.session.id]);

  // -----------------------------------------------------------------------
  // Runtime notifications
  // -----------------------------------------------------------------------
  useEffect(() => {
    let disposed = false;
    // Text deltas, plus finished assistant messages held until the next frame.
    let pendingDeltas: Extract<RuntimeNotification, { method: "item/delta" | "item/completed" }>[] = [];
    let deltaFrame: number | null = null;

    const flushPendingDeltas = () => {
      if (deltaFrame !== null) {
        window.cancelAnimationFrame(deltaFrame);
        deltaFrame = null;
      }
      if (disposed || pendingDeltas.length === 0) {
        pendingDeltas = [];
        return;
      }
      const batch = pendingDeltas;
      pendingDeltas = [];
      sessionActions.setSnapshot((prev) => applyNotifications(prev, batch));
    };

    const unsubNotifications = window.eidosRuntime?.onNotification?.((notification) => {
      if (notification.method === "item/delta") {
        pendingDeltas.push(notification);
        if (deltaFrame === null) {
          deltaFrame = window.requestAnimationFrame(flushPendingDeltas);
        }
        return;
      }
      // The Runtime commits a final answer with its Run but sends two notifications.
      // Holding the answer for one frame lets the Run's notification apply with it,
      // so the Feed never shows a finished answer as a note of a Run still working.
      if (notification.method === "item/completed" && notification.params.item.kind === "assistant_message") {
        handleContextUsageNotification(notification);
        gitReviewActions.handleNotification(notification);
        pendingDeltas.push(notification);
        if (deltaFrame === null) {
          deltaFrame = window.requestAnimationFrame(flushPendingDeltas);
        }
        return;
      }
      if (deltaFrame !== null) {
        window.cancelAnimationFrame(deltaFrame);
        deltaFrame = null;
      }
      const drained = pendingDeltas;
      pendingDeltas = [];

      handleContextUsageNotification(notification);
      gitReviewActions.handleNotification(notification);
      if (notification.method === "run/thinking") {
        // A summary can arrive after the Run's terminal notification; ignore it.
        if (!endedThinkingRuns.current.has(notification.params.runId)) {
          setLiveThinking((prev) => applyThinking(prev, notification.params));
        }
        if (drained.length > 0) {
          sessionActions.setSnapshot((prev) => applyNotifications(prev, drained));
        }
        return;
      }
      if (notification.method === "run/approvalReviewProgress") {
        if (!endedThinkingRuns.current.has(notification.params.runId)) {
          setLiveApprovalReview((prev) => applyApprovalReviewProgress(prev, notification.params));
        }
        if (drained.length > 0) {
          sessionActions.setSnapshot((prev) => applyNotifications(prev, drained));
        }
        return;
      }
      if (
        notification.method === "run/updated"
        && notification.params.run.status !== "waiting_approval"
      ) {
        setLiveApprovalReview((prev) => clearApprovalReview(prev, notification.params.run.id));
      }
      if (
        (notification.method === "run/updated" || notification.method === "run/completed")
        && ENDED_RUN_STATUSES.has(notification.params.run.status)
      ) {
        endedThinkingRuns.current.add(notification.params.run.id);
        setLiveThinking((prev) => clearThinking(prev, notification.params.run.id));
        setLiveApprovalReview((prev) => clearApprovalReview(prev, notification.params.run.id));
      }
      if (notification.method === "project/updated") {
        void sessionActions.loadProjects();
      } else if (notification.method === "sidebar/pinsChanged") {
        sidebarPins.handleChanged(notification.params.eventId);
      } else if (notification.method === "run/queueChanged") {
        void sessionActions.refreshCompletedSession(notification.params.change.sessionId);
      } else if (notification.method === "session/titleUpdated") {
        sessionActions.handleTitleNotification(notification.params);
      } else if (
        notification.method === "run/started"
        || notification.method === "run/updated"
        || notification.method === "run/completed"
      ) {
        const { run } = notification.params;
        sessionActions.handleRunNotification(run);
        if (notification.method === "run/completed") {
          approvalActions.clearApprovalsForRun(run.id);
          void sessionActions.refreshCompletedSession(notification.params.sessionId);
        }
      } else if (
        notification.method === "approval/resolved"
        || notification.method === "approval/canceled"
      ) {
        approvalActions.removeApproval(notification.params.approvalId);
        setLiveApprovalReview((prev) => clearApprovalReview(prev, notification.params.runId));
      }
      const batch = drained.length > 0 ? [...drained, notification] : [notification];
      sessionActions.setSnapshot((prev) => applyNotifications(prev, batch));
    });

    const unsubApprovals = window.eidosRuntime?.onApprovalRequest?.((request) => {
      approvalActions.addApproval(request);
    });

    return () => {
      // Re-subscribing must not lose queued text or a held completion.
      flushPendingDeltas();
      disposed = true;
      pendingDeltas = [];
      unsubNotifications?.();
      unsubApprovals?.();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleContextUsageNotification, gitReviewActions.handleNotification]);

  // -----------------------------------------------------------------------
  // Keyboard shortcuts from Main process menu
  // -----------------------------------------------------------------------
  const hasBlockingModal =
    Boolean(sessionToDelete) ||
    deleteBusy ||
    Boolean(projectToEdit) ||
    Boolean(projectToDelete) ||
    projectDeleteBusy ||
    Boolean(createBranchSessionId) ||
    Boolean(handoffSessionId) ||
    Boolean(draftGit.requestedSwitch) ||
    projectPickerOpen ||
    createProjectOpen ||
    sessionState.pending.branchSessionId !== undefined ||
    sessionState.pending.creatingBranchSessionId !== undefined ||
    sessionState.pending.handoffSessionId !== undefined ||
    sessionState.pending.creatingSession === true;

  useEffect(() => {
    const unsubNewTask = window.eidosRuntime?.onShortcut?.(IPC.APP_NEW_TASK, () => {
      if (hasBlockingModal || settingsOpen) return;
      handleCreateSession();
    });
    const unsubOpenWorkspace = window.eidosRuntime?.onShortcut?.(IPC.APP_OPEN_WORKSPACE, () => {
      if (hasBlockingModal || settingsOpen) return;
      setProjectPickerOpen(true);
    });
    return () => {
      unsubNewTask?.();
      unsubOpenWorkspace?.();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasBlockingModal, settingsOpen]);

  // -----------------------------------------------------------------------
  // Extension refresh when settings open
  // -----------------------------------------------------------------------
  useEffect(() => {
    if (!settingsOpen || runtimeStatus.state !== "ready" || !isStorageReady) return;
    void extensionActions.load();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsOpen, runtimeStatus.state, isStorageReady]);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_OPEN_KEY, String(next));
      } catch {}
      return next;
    });
  }, []);

  const personalOpenRef = useRef(false);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const isCmdOrCtrl = event.metaKey || event.ctrlKey;
      if (isCmdOrCtrl && event.key.toLowerCase() === "k" && !(event.target as Element)?.closest(".terminal-panel")) { event.preventDefault(); setSearchMode("global"); }
      if (isCmdOrCtrl && event.key.toLowerCase() === "f" && !settingsOpen && !automationsOpen && !personalOpenRef.current && !(event.target as Element)?.closest(".terminal-panel,.browser-panel,.workspace-preview")) {
        event.preventDefault(); setSearchMode("session");
        const input = document.querySelector<HTMLInputElement>(".workspace-main-column > .find-bar input"); input?.focus(); input?.select();
      }
      if (isCmdOrCtrl && (event.key === "b" || event.key === "B")) {
        event.preventDefault();
        if (!settingsOpen && !automationsOpen) toggleSidebar();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleSidebar, settingsOpen, automationsOpen]);

  // -----------------------------------------------------------------------
  // Session Selection & Creation with Model re-eval
  const handleNavigateToSession = useCallback((target: string) => {
    searchSelection.current += 1;
    setAutomationsOpen(false);
    if (target === PERSONAL) return;
    if (target === "draft") {
      sessionActions.startDraft();
      return;
    }
    const targetSession = sessionState.sessions.find((s) => s.id === target);
    if (targetSession) {
      void sessionActions.selectSession(targetSession);
    } else {
      void sessionActions.selectSession({
        id: target,
        workspaceRoot: "",
        executionMode: "local",
        taskStatus: "in_progress",
        createdAt: 0,
        updatedAt: 0,
      });
    }
  }, [sessionState.sessions, sessionActions]);

  const [navHistoryState, navHistoryActions] = useNavigationHistory(handleNavigateToSession);

  const personalOpen = navHistoryState.history[navHistoryState.currentIndex] === PERSONAL;
  personalOpenRef.current = personalOpen;
  useEffect(() => sessionActions.setSessionVisible(!personalOpen), [personalOpen, sessionActions.setSessionVisible]);
  const personal = usePersonal(
    isStorageReady && runtimeStatus.state === "ready",
    personalOpen && !settingsOpen && !automationsOpen,
    approvalState,
    (sessionIds) => {
      sessionActions.forgetSessions(sessionIds);
      sessionIds.forEach(forgetSessionView);
    },
  );
  const sidebarSessions = useMemo(() => sessionState.sessions.filter(s =>
    !s.projectless || !personal.sessionIds.has(s.id) || s.id === sessionState.navigationSessionId && !personalOpen
  ), [sessionState.sessions, personal.sessionIds, sessionState.navigationSessionId, personalOpen]);

  // Initialize history with initial session or draft once
  useEffect(() => {
    if (navHistoryState.history.length === 0) {
      if (sessionState.snapshot?.session.id) {
        navHistoryActions.init(sessionState.snapshot.session.id);
      } else if (sessionState.draft) {
        navHistoryActions.init("draft");
      }
    }
  }, [sessionState.snapshot?.session.id, sessionState.draft, navHistoryState.history.length, navHistoryActions]);

  const canGoBack = settingsOpen || automationsOpen || navHistoryState.canGoBack;
  const canGoForward = !settingsOpen && !automationsOpen && navHistoryState.canGoForward;
  const handleGoBack = useCallback(() => {
    if (settingsOpen) {
      setSettingsOpen(false);
    } else if (automationsOpen) {
      setAutomationsOpen(false);
    } else {
      void navHistoryActions.goBack();
    }
  }, [settingsOpen, automationsOpen, navHistoryActions]);
  const handleGoForward = useCallback(() => {
    if (!settingsOpen && !automationsOpen) {
      void navHistoryActions.goForward();
    }
  }, [settingsOpen, automationsOpen, navHistoryActions]);

  function clearSearchTarget() { searchSelection.current += 1; setSearchTarget(undefined); }

  async function navigateAndHighlightSessionHit(target: {
    sessionId: string;
    itemId?: string | undefined;
    query?: string | undefined;
    occurrence?: number | undefined;
    closeGlobalSearch?: boolean | undefined;
  }): Promise<void> {
    const selection = ++searchSelection.current;
    let session = sessionState.sessions.find((candidate) => candidate.id === target.sessionId);
    if (!session) {
      try {
        session = (await window.eidosRuntime.readSession(target.sessionId)).session;
      } catch {
        if (selection === searchSelection.current) {
          navHistoryActions.navigateTo(target.sessionId);
          handleNavigateToSession(target.sessionId);
        }
        return;
      }
    }
    if (selection !== searchSelection.current) return;
    setSettingsOpen(false);
    setAutomationsOpen(false);
    navHistoryActions.navigateTo(session.id);
    let loaded = await sessionActions.selectSession(session, target.itemId);
    if (selection !== searchSelection.current) return;
    if (!loaded && target.itemId) {
      loaded = await sessionActions.selectSession(session);
      if (selection !== searchSelection.current) return;
    }
    if (loaded && target.itemId && target.query && loaded.items.some((item) => item.id === target.itemId)) {
      setSearchTarget({ itemId: target.itemId, query: target.query, occurrence: target.occurrence ?? 0, revision: Date.now() });
    }
    if (target.closeGlobalSearch && searchMode === "global") setSearchMode(undefined);
  }

  async function handleSearchSelect(hit: SearchHit, query: string): Promise<void> {
    await navigateAndHighlightSessionHit({
      sessionId: hit.sessionId,
      itemId: hit.itemId ?? undefined,
      query,
      occurrence: hit.occurrence ?? 0,
      closeGlobalSearch: true,
    });
  }

  const handleOpenHistoryMatch = useCallback((target: {
    sessionId: string;
    itemId?: string | undefined;
    query?: string | undefined;
  }): void => {
    void navigateAndHighlightSessionHit(target);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionState.sessions, sessionActions, navHistoryActions, handleNavigateToSession, searchMode]);

  const openSessionRef = useRef(navigateAndHighlightSessionHit);
  openSessionRef.current = navigateAndHighlightSessionHit;

  useEffect(() => {
    const unsubOpenSession = window.eidosRuntime?.onOpenSession?.((sessionId) => {
      if (hasBlockingModal) return;
      void openSessionRef.current({ sessionId });
    });
    return () => {
      unsubOpenSession?.();
    };
  }, [hasBlockingModal]);

  async function handleSelectSession(session: Session) {
    searchSelection.current += 1;
    setSearchTarget(undefined); setSearchMode(undefined);
    setAutomationsOpen(false);
    navHistoryActions.navigateTo(session.id);
    return sessionActions.selectSession(session);
  }

  function handleCreateSession(project?: Project | null): void {
    setAutomationsOpen(false);
    navHistoryActions.navigateTo("draft");
    sessionActions.startDraft(project);
  }

  async function handleSelectProject(): Promise<void> {
    setCreateProjectError(undefined);
    setProjectPickerOpen(true);
  }

  function handleSelectProjectFromPicker(project: Project): void {
    setProjectPickerOpen(false);
    handleCreateSession(project);
  }

  const projectCreateRetry = useRef(new ProjectMutationRetry());
  const projectEditRetry = useRef(new ProjectMutationRetry());

  function handleOpenCreateProject(): void {
    projectCreateRetry.current.reset();
    setProjectPickerOpen(false);
    setCreateProjectError(undefined);
    setCreateProjectFolder(undefined);
    setCreateProjectOpen(true);
  }

  async function handleSelectProjectFolder(): Promise<void> {
    try {
      const workspace = await window.eidosRuntime.selectWorkspace();
      if (workspace) {
        setCreateProjectFolder(workspace);
        setCreateProjectError(undefined);
      }
    } catch (cause) {
      setCreateProjectError(userFacingError(cause));
    }
  }

  async function handleCreateProject(name: string | undefined, workspaceRoot: string): Promise<void> {
    setCreateProjectBusy(true);
    setCreateProjectError(undefined);
    const project = await sessionActions.createProject(name, workspaceRoot);
    setCreateProjectBusy(false);
    if (!project) {
      setCreateProjectError(sessionState.error ?? t("项目创建失败，请重试。"));
      return;
    }
    setCreateProjectOpen(false);
    handleCreateSession(project);
  }

  async function handleCreateProjectFolders(name: string | undefined, roots: ProjectRootInput[], primaryRootId: string) {
    const first = roots[0]; if (!first) return;
    setCreateProjectBusy(true); setCreateProjectError(undefined);
    try {
      const project = await window.eidosRuntime.createProjectFolders(projectCreateRetry.current.prepare({
        roots: [first, ...roots.slice(1)], primaryRootId, ...(name ? { name } : {}),
      }));
      await sessionActions.loadProjects();
      setCreateProjectOpen(false); handleCreateSession(project);
    } catch (cause) { setCreateProjectError(userFacingError(cause)); }
    finally { setCreateProjectBusy(false); }
  }

  async function handleEditProject(project: Project) {
    projectEditRetry.current.reset();
    const generation = ++projectEditorGeneration.current;
    setProjectToEdit(project); setProjectEditBusy(true); setProjectEditError(undefined);
    try {
      const latest = await window.eidosRuntime.readProject(project.id);
      if (generation === projectEditorGeneration.current) setProjectToEdit(latest);
    } catch (cause) {
      if (generation === projectEditorGeneration.current) setProjectEditError(userFacingError(cause));
    } finally { if (generation === projectEditorGeneration.current) setProjectEditBusy(false); }
  }

  async function handleSaveProject(name: string | undefined, roots: ProjectRootInput[], primaryRootId: string) {
    if (!projectToEdit) return;
    const first = roots[0]; if (!first) return;
    setProjectEditBusy(true); setProjectEditError(undefined);
    try {
      const updatedProject = await window.eidosRuntime.updateProject(projectEditRetry.current.prepare({
        projectId: projectToEdit.id, expectedRevision: projectToEdit.revision ?? 1,
        roots: [first, ...roots.slice(1)], primaryRootId, ...(name ? { name } : {}),
      }));
      sessionActions.updateDraftProject(updatedProject);
      setProjectToEdit(undefined); await sessionActions.loadProjects();
    } catch (cause) { setProjectEditError(userFacingError(cause)); }
    finally { setProjectEditBusy(false); }
  }

  function handleCreateInProject(workspaceRoot: string): void {
    const project = sessionState.projects.find((item) => item.workspaceRoot === workspaceRoot);
    handleCreateSession(project ?? null);
  }

  async function confirmCreateBranch(branch: string): Promise<void> {
    if (!createBranchSessionId) return;
    const result = createBranchMode === "local"
      ? await sessionActions.createLocalBranch(createBranchSessionId, branch)
      : await sessionActions.createSessionBranch(createBranchSessionId, branch);
    if (result) {
      setCreateBranchSessionId(undefined);
      setCreateBranchMode("worktree");
      gitReviewActions.refresh();
    }
  }

  function openCreateBranch(sessionId: string, mode: CreateBranchMode): void {
    sessionActions.setError(undefined);
    setCreateBranchMode(mode);
    setCreateBranchSessionId(sessionId);
  }

  async function switchLocalBranch(branch: string): Promise<void> {
    const sessionId = sessionState.snapshot?.session.id;
    if (!sessionId || !branch || branch === sessionBranch) return;
    const result = await sessionActions.switchLocalBranch(sessionId, branch);
    if (result) gitReviewActions.refresh();
  }

  async function confirmDraftGitSwitch(): Promise<void> {
    const repositoryRoot = draftGit.requestedSwitch?.observed.repositoryRoot;
    const result = await draftGit.confirmSwitch();
    if (result?.status === "rejected") {
      showToast(result.message, "error");
      return;
    }
    if (!result) return;
    const { branch } = result;
    if (repositoryRoot) {
      const affected = sessionState.sessions.filter((session) => session.executionMode !== "worktree" && !session.worktree
        && (session.roots?.[0]?.repositoryRoot ?? session.workspaceRoot) === repositoryRoot);
      gitReviewActions.invalidateCachedStatuses(affected.map((session) => session.id));
    }
    showToast(t("本地工作区已切换到 {{branch}}。", { branch }), "success");
  }

  async function confirmHandoff(target: "local" | "worktree", branch?: string): Promise<void> {
    if (!handoffSessionId) return;
    const current = sessionState.snapshot;
    if (target === "local" && current?.session.executionMode === "local") {
      if (!branch || branch === sessionBranch) return;
      const switched = await sessionActions.switchLocalBranch(handoffSessionId, branch);
      if (switched) {
        setHandoffSessionId(undefined);
        gitReviewActions.refresh();
      }
      return;
    }
    const loaded = await sessionActions.handoffSession(handoffSessionId, target);
    if (loaded) setHandoffSessionId(undefined);
  }

  function requestExecutionModeChange(target: "local" | "worktree"): void {
    const current = sessionState.snapshot ?? sessionState.draft;
    if (!current || current.session.executionMode === target) return;
    if (sessionState.draft && !sessionState.snapshot) {
      sessionActions.updateDraftExecutionMode(target);
      return;
    }
    setHandoffSessionId(current.session.id);
  }

  // -----------------------------------------------------------------------
  // Rename flow
  // -----------------------------------------------------------------------
  async function beginRename(session: Session): Promise<void> {
    let targetSnapshot = sessionState.snapshot;
    if (targetSnapshot?.session.id !== session.id) {
      targetSnapshot = await handleSelectSession(session);
    }
    if (!targetSnapshot || targetSnapshot.session.id !== session.id) {
      return;
    }
    setTitleDraft(targetSnapshot.session.title ?? t("新会话"));
    setRenamingSessionId(session.id);
  }

  async function submitRename(): Promise<void> {
    const sid = sessionState.snapshot?.session.id;
    if (!sid || renamingSessionId !== sid || !titleDraft.trim()) return;
    try {
      await sessionActions.renameSession(sid, titleDraft.trim());
      setRenamingSessionId(undefined);
    } catch (cause) {
      showToast(userFacingError(cause), "error");
    }
  }

  // -----------------------------------------------------------------------
  // Delete flow
  // -----------------------------------------------------------------------
  function requestDeleteSession(session: Session): void {
    setSessionToDelete(session);
  }

  function forgetSessionView(sessionId: string): void {
    disposeSessionTerminals(sessionId);
    delete dockSeqBySessionRef.current[sessionId];
    setDockBySession((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    navHistoryActions.removeSession(sessionId);
  }

  async function confirmDelete(): Promise<void> {
    if (!sessionToDelete) return;
    setDeleteBusy(true);
    const result = await sessionActions.deleteSession(sessionToDelete);
    setDeleteBusy(false);
    if (result.confirmed) {
      forgetSessionView(sessionToDelete.id);
      setSessionToDelete(undefined);
    }
  }

  function requestDeleteProject(project: Project): void {
    setProjectToDelete(project);
  }

  async function confirmDeleteProject(): Promise<void> {
    if (!projectToDelete) return;
    setProjectDeleteBusy(true);
    const result = await sessionActions.deleteProject(projectToDelete);
    setProjectDeleteBusy(false);
    if (result.confirmed) {
      setProjectToDelete(undefined);
    }
  }

  // -----------------------------------------------------------------------
  // Run submission and revision
  // -----------------------------------------------------------------------
  async function changeWorkMode(mode: ComposerWorkMode): Promise<boolean> {
    if (!approvalSessionId || goals.busy) return false;
    let goal = goals.view.goal;
    if (sessionState.snapshot && (!goals.loaded || goals.error)) {
      const refreshed = await goals.refresh(true);
      if (!refreshed) return false;
      goal = refreshed.goal;
    }
    // Team mode works with an active goal: the goal keeps driving the lead and its team.
    if (mode !== "goal" && mode !== "team" && goal?.status === "active") {
      if (!await goals.execute({ action: "pause", expectedRevision: goal.revision })) return false;
    }
    setWorkModes((previous) => ({ ...previous, [approvalSessionId]: mode }));
    return true;
  }

  async function changeGoal(action: "pause" | "resume" | "clear"): Promise<void> {
    const goal = goals.view.goal;
    if (!goal || !approvalSessionId) return;
    if (action === "resume" && !modelState.selectedModelId) return;
    if (await goals.execute({ action, expectedRevision: goal.revision,
      ...(action === "resume" ? { model: { modelId: modelState.selectedModelId!, ...(modelState.reasoningSelection ? { reasoningSelection: modelState.reasoningSelection } : {}) },
        approvalMode, ...(approvalMode === "full_access" ? { fullAccessConfirmation: "full-access-v1" as const } : {}) } : {}) })) {
      setWorkModes((previous) => ({ ...previous, [approvalSessionId]: action === "resume" ? "goal" : "execute" }));
    }
  }

  async function handleSubmit(): Promise<void> {
    if (!modelState.selectedModelId) return;
    const trimmedInput = runState.input.trim();
    const reviewCommand = /^\/review(?:\s+(.*))?$/.exec(trimmedInput);
    const reviewInputOverride = reviewCommand
      ? t("请使用 review-agent 规范对{{value}}执行只读代码审阅，并按 `### [P0-P3] 标题 — relative/path:line` 格式输出结构化问题与 **建议修改**。", { value: reviewCommand[1]?.trim() ? `“${reviewCommand[1].trim()}”` : t("当前工作区 Git 变更") })
      : undefined;
    const command = /^\/(goal|plan|team)(?:\s|$)/.exec(trimmedInput);
    if (command?.[1] === "team" && !teamAvailable) return;
    const submissionMode: ComposerWorkMode = command?.[1] === "goal" ? "goal" : command?.[1] === "plan" ? "plan"
      : command?.[1] === "team" ? "team" : workMode;
    if (command && !await changeWorkMode(submissionMode)) return;
    if (!command && submissionMode !== "goal" && submissionMode !== "team" && goals.view.goal?.status === "active"
        && !await changeWorkMode(submissionMode)) return;
    if ((command?.[1] === "goal" || command?.[1] === "team") && !runState.input.trim().replace(/^\/(goal|team)(?:\s+|$)/, "").trim()) {
      runActions.setInput("");
      return;
    }
    let currentGoal = goals.view.goal;
    if (submissionMode === "goal" && sessionState.snapshot && (!goals.loaded || goals.error)) {
      const refreshed = await goals.refresh(true);
      if (!refreshed) return;
      currentGoal = refreshed.goal;
    }
    const startsGoal = submissionMode === "goal" && currentGoal?.status !== "active";
    const submissionOptions: RunPlanningOptions = { workMode: submissionMode === "plan" ? "plan" : "execute",
      ...(startsGoal ? { goalMode: true } : {}),
      ...((submissionMode === "goal" && currentGoal) || (submissionMode === "team" && currentGoal?.status === "active")
        ? { goalRevision: currentGoal.revision } : {}),
      ...(submissionMode === "team" && teamAvailable ? { teamMode: true } : {}) };
    // Team mode is one-shot: the proposal and the team carry it from here.
    const projectedMode: ComposerWorkMode = submissionMode !== "team" ? submissionMode
      : currentGoal?.status === "active" || startsGoal ? "goal" : "execute";
    const draftSnapshot = sessionState.draft;
    if (draftSnapshot && !sessionState.snapshot) {
      if (startingDraftId) return;
      const draftInput = runState.input;
      const draftReferences = runState.references;
      if (!draftInput.trim() && !draftReferences.length) return;
      const workspaceNameHint = draftInput.trim()
        ? Array.from(draftInput.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 512).join("")
        : t("附件任务");
      setStartingDraftId(draftSnapshot.session.id);
      try {
        const worktree = await draftGit.prepareSubmission().catch((cause: unknown) => {
          showToast(userFacingError(cause), "error");
          return undefined;
        });
        if (!worktree) return;
        const materialized = await sessionActions.materializeDraft(workspaceNameHint, worktree, draftRemoteTarget?.id);
        if (!materialized) return;
        navHistoryActions.replaceCurrent(materialized.session.id);
        const started = await runActions.submitInput({
          snapshot: materialized,
          selectedModelId: modelState.selectedModelId,
          reasoningSelection: modelState.reasoningSelection,
          approvalMode,
          remoteFullAccessConnectionId,
          planning: submissionOptions,
          isStorageReady,
          inputOverride: draftInput,
          referencesOverride: draftReferences,
          onRunProjected: (sessionId, run) => {
            sessionActions.projectRun(sessionId, run);
            setWorkModes((previous) => ({ ...previous, [sessionId]: projectedMode }));
            if (remoteFullAccessConnectionId && run.approvalMode === "full_access") {
              setApprovalModes((previous) => ({
                ...previous, [sessionId]: { mode: "full_access", remoteConnectionId: remoteFullAccessConnectionId },
              }));
            }
            if (draftSnapshot.runs.length === 0) {
              setRunDefaults(saveRunDefaults(remoteFullAccessConnectionId
                ? { modelId: run.modelId, approvalMode: runDefaults.approvalMode ?? "auto_review" }
                : run));
            }
          },
        });
        if (started) {
          runActions.clearDraftIfUnchanged(draftSnapshot.session.id, draftInput, draftReferences);
          sessionActions.discardDraft();
        } else {
          const rolledBack = await sessionActions.rollbackMaterializedSession(materialized.session, draftSnapshot);
          if (!rolledBack) sessionActions.setError(t("Run 启动结果不明确，已保留 Session 供检查。"));
        }
      } finally {
        setStartingDraftId((current) => current === draftSnapshot.session.id ? undefined : current);
      }
      return;
    }
    if (!sessionState.snapshot) return;
    const submitted = await runActions.submitInput({
      snapshot: sessionState.snapshot,
      selectedModelId: modelState.selectedModelId,
      reasoningSelection: modelState.reasoningSelection,
      approvalMode,
      remoteFullAccessConnectionId,
      planning: submissionOptions,
      ...(reviewInputOverride !== undefined ? { inputOverride: reviewInputOverride } : {}),
      isStorageReady,
      onRunProjected: (sessionId, run) => {
        sessionActions.projectRun(sessionId, run);
        setWorkModes((previous) => ({ ...previous, [sessionId]: projectedMode }));
        void goals.refresh();
        if (submissionMode === "team") void teams.refresh();
      },
    });
    if (!submitted && submissionMode === "goal") void goals.refresh();
  }

  async function submitPlan(plan: PlanDocument, feedback?: string): Promise<boolean> {
    if (!sessionState.snapshot || !modelState.selectedModelId) return false;
    const mode = feedback === undefined ? "execute" : "plan";
    if (!await changeWorkMode(mode)) return false;
    const started = await runActions.submitInput({
      snapshot: sessionState.snapshot,
      selectedModelId: modelState.selectedModelId,
      reasoningSelection: modelState.reasoningSelection,
      approvalMode,
      remoteFullAccessConnectionId,
      planning: { workMode: mode, planId: plan.id, planRevision: plan.revision },
      inputOverride: feedback === undefined ? t("按已确认的计划执行。") : t("请根据以下意见修改计划：\n{{feedback}}", { feedback }),
      isStorageReady,
      onRunProjected: sessionActions.projectRun,
    });
    if (started) setWorkModes((previous) => ({ ...previous, [plan.sessionId]: mode }));
    return started;
  }

  async function handleReviewFeedback(feedback: string): Promise<void> {
    if (!sessionState.snapshot || !modelState.selectedModelId) return;
    await runActions.submitInput({
      snapshot: sessionState.snapshot,
      selectedModelId: modelState.selectedModelId,
      reasoningSelection: modelState.reasoningSelection,
      approvalMode,
      remoteFullAccessConnectionId,
      isStorageReady,
      inputOverride: feedback,
      onRunProjected: sessionActions.projectRun,
    });
  }

  const reviseLatestRun = useCallback(async (run: Run, userInput?: string, references?: string[]): Promise<boolean> => {
    const snapshot = sessionState.snapshot;
    if (!snapshot || run.sessionId !== snapshot.session.id) return false;
    return runActions.reviseRun({
      snapshot,
      sourceRunId: run.id,
      approvalMode,
      remoteFullAccessConnectionId,
      ...(userInput !== undefined ? { userInput } : {}),
      ...(references !== undefined ? { references } : {}),
      isStorageReady,
      onRunProjected: sessionActions.projectRun,
      onRevisionProjected: (revision) => {
        responseActionActions.projectRevision(snapshot.session.id, revision);
      },
      onRefreshSession: sessionActions.refreshCompletedSession,
    });
  }, [approvalMode, remoteFullAccessConnectionId, isStorageReady, responseActionActions, runActions, sessionActions, sessionState.snapshot]);

  // -----------------------------------------------------------------------
  // Render
  // -----------------------------------------------------------------------
  const { composerMode, activeRun, input } = runState;
  const activeApprovalMode = activeRun?.approvalMode ?? approvalMode;
  const rosterApprovalMode = remoteApprovalTarget && activeApprovalMode === "full_access" ? "manual" : activeApprovalMode;
  const { snapshot } = sessionState;
  const currentSnapshot = snapshot ?? sessionState.draft;
  const isDraft = Boolean(!snapshot && sessionState.draft);
  const latestForkableItem = currentSnapshot && !isDraft
    ? currentSnapshot.items
      .filter((item) => item.kind === "assistant_message" && item.status === "completed" && !item.incomplete && Boolean(item.content))
      .at(-1)
    : undefined;
  const showWelcome = Boolean(currentSnapshot
    && (isDraft || (currentSnapshot.session.taskStatus === "new"
      && currentSnapshot.runs.length === 0 && currentSnapshot.items.length === 0))
    && !(startingDraftId && sessionState.draft?.session.id === startingDraftId));
  // 上下文栏只服务于首次 Run 之前：项目、执行方式和分支一旦被 Run 固定就不再可选。
  // runs 是本地即时事实，taskStatus 来自权威快照；两者都指向"尚未开始"才展示。
  const showSessionSetup = Boolean(currentSnapshot
    && currentSnapshot.session.taskStatus === "new"
    && currentSnapshot.runs.length === 0);
  const needsCompleteHistory = Boolean(
    openTabs.some((tab) => tab.kind === "text-review" || tab.kind === "review")
    || (environmentPopoverOpen && !currentSnapshot?.declaredOutputs && Boolean(currentSnapshot?.previousItemId)),
  );
  const completeSessionItems = useCompleteSessionItems(
    currentSnapshot && !isDraft ? currentSnapshot.session.id : undefined,
    currentSnapshot?.items ?? EMPTY_ITEMS,
    currentSnapshot?.previousItemId,
    currentSnapshot?.runs ?? EMPTY_RUNS,
    needsCompleteHistory,
  );
  const outputArtifacts = useMemo(
    () => mergeOutputArtifacts(currentSnapshot?.declaredOutputs, completeSessionItems.items),
    [currentSnapshot?.declaredOutputs, completeSessionItems.items],
  );
  const { approvals, respondingApprovalIds, respondingKindByApprovalId, errorsByApprovalId } = approvalState;
  const currentSessionId = currentSnapshot?.session.id;
  const feedModels = modelState.list?.models ?? EMPTY_MODELS;
  const feedAgents = agents.state?.agents ?? EMPTY_AGENTS;
  const feedApprovals = useMemo(
    () => (currentSessionId ? approvals.filter((a) => a.sessionId === currentSessionId) : []),
    [approvals, currentSessionId],
  );
  const feedVisibleRuns = useMemo(
    () => (currentSnapshot ? currentSnapshot.runs.filter((run) => !isQueuedMessage(run)) : EMPTY_RUNS),
    [currentSnapshot?.runs],
  );
  const feedVisibleItems = useMemo(() => {
    if (!currentSnapshot) return EMPTY_ITEMS;
    const queuedRunIds = new Set(
      currentSnapshot.runs.filter((run) => isQueuedMessage(run)).map((run) => run.id),
    );
    if (queuedRunIds.size === 0) return currentSnapshot.items;
    return currentSnapshot.items.filter((item) => !queuedRunIds.has(item.runId));
  }, [currentSnapshot?.items, currentSnapshot?.runs]);
  const todoModel = useMemo(
    () => todoTrayModel(currentSnapshot),
    [currentSnapshot?.runs, currentSnapshot?.items, currentSnapshot?.currentTodoList, getLanguage()],
  );
  const handleFeedLoadOlder = useCallback(() => {
    void sessionActions.loadOlderSession();
  }, [sessionActions.loadOlderSession]);

  const handleFeedRetryLoadPending = useCallback(() => {
    void approvalActions.loadPending();
  }, [approvalActions]);

  const handleFeedFeedback = useCallback(async (itemId: string, feedback: ResponseFeedbackValue | null) => {
    if (currentSessionId) {
      await responseActionActions.setFeedback(currentSessionId, itemId, feedback);
    }
  }, [currentSessionId, responseActionActions]);

  const handleFeedRegenerate = useCallback(async (run: Run) => {
    await reviseLatestRun(run);
  }, [reviseLatestRun]);

  const createConversationFork = useCallback(async (source: Session, item: Item, kind: "same_workspace" | "new_worktree") => {
    const loaded = await sessionActions.forkSession(source.id, item.id,
      kind === "same_workspace" ? { kind } : { kind, state: "current_workspace" });
    if (loaded) {
      setForkSelection(null);
      const inheritedCount = loaded.session.forkedFrom?.itemCount ?? 0;
      showToast(t("本会话从历史回答分叉，已继承 {{count}} 条记录。", { count: inheritedCount }), "info", 3500);
      requestAnimationFrame(() => composerRef.current?.focus());
    }
  }, [sessionActions.forkSession, showToast]);
  const handleFeedFork = useCallback((item: Item) => {
    const source = sessionState.snapshot?.session;
    if (!source || sessionState.pending.creatingSession) return;
    const sourceHasGit = source.roots === undefined
      ? source.project?.gitAvailable === true
      : source.roots[0]?.repositoryRoot !== undefined;
    if (!sourceHasGit) {
      void createConversationFork(source, item, "same_workspace");
      return;
    }
    setForkTarget(source.executionMode === "worktree" ? "new_worktree" : "same_workspace");
    setForkSelection({ session: source, item });
  }, [sessionState.snapshot?.session, sessionState.pending.creatingSession, createConversationFork]);

  const handleFeedEditResend = useCallback((run: Run, editedInput?: string, references?: string[]) => {
    return reviseLatestRun(run, editedInput, references);
  }, [reviseLatestRun]);

  const agentApprovalCounts = Object.fromEntries((agents.state?.agents ?? []).map((agent) => [
    agent.sessionId,
    approvals.filter((request) => request.sessionId === agent.sessionId).length,
  ]));
  const pendingAgentApprovals = Object.values(agentApprovalCounts).reduce((total, count) => total + count, 0);
  const sessionWorktree = currentSnapshot?.session.worktree;
  const sessionIsLocal = currentSnapshot?.session.executionMode === "local"
    || (currentSnapshot?.session.executionMode === undefined && sessionWorktree === undefined);
  const draftGitReferenceNotice = isDraft && workspaceReferenceIds.length > 0
    ? !sessionIsLocal
      ? t("文件引用来自源工作区，内容可能与新工作树不同。")
      : workspaceReferenceIds.some((id) => olderWorkspaceReferences.includes(id))
        ? t("部分文件引用来自切换前的工作区。你可以移除后重新选择。")
        : undefined
    : undefined;
  // A heads-up about attached references, not a lasting state: show it once in the global toast.
  useEffect(() => {
    if (draftGitReferenceNotice) showToast(draftGitReferenceNotice, "info");
  }, [draftGitReferenceNotice, showToast]);
  const selectedProject = currentSnapshot?.session.project?.id
    ? sessionState.projects.find((project) => project.id === currentSnapshot.session.project?.id)
    : undefined;
  const sessionProject = isDraft ? selectedProject ?? currentSnapshot?.session.project
    : currentSnapshot?.session.project ? { ...currentSnapshot.session.project, ...(selectedProject?.name ? { name: selectedProject.name } : {}) } : undefined;
  // Draft 状态下也允许根据关联项目类型计算 hasProject/hasGit，
  // 使环境信息在新会话有项目时也能显示。
  const sessionHasProject = Boolean(currentSnapshot && currentSnapshot.session.projectless !== true && sessionProject);
  const sessionHasGit = isDraft
    ? (draftGitContext?.gitAvailable ?? sessionProject?.gitAvailable) === true
    : currentSnapshot?.session.roots !== undefined
      ? currentSnapshot.session.roots[0]?.repositoryRoot !== undefined
      : sessionProject?.gitAvailable === true;
  useEffect(() => {
    if (!isStorageReady || !currentSessionId || isDraft || !sessionHasGit || typeof window.eidosRuntime?.listCheckpoints !== "function") {
      setCheckpoints([]);
      return;
    }
    let cancelled = false;
    void window.eidosRuntime.listCheckpoints(currentSessionId)
      .then((list) => { if (!cancelled) setCheckpoints(list); })
      .catch(() => { if (!cancelled) setCheckpoints([]); });
    return () => { cancelled = true; };
  }, [isStorageReady, currentSessionId, isDraft, sessionHasGit, currentSnapshot?.runs.length, activeRun?.id, activeRun?.status]);
  const checkpointsByRunId = useMemo(
    () => new Map(checkpoints.map((checkpoint) => [checkpoint.runId, checkpoint] as const)),
    [checkpoints],
  );
  const confirmCheckpointRewind = useCallback(async () => {
    if (!checkpointToRewind || !currentSessionId || typeof window.eidosRuntime?.rewindCheckpoint !== "function") return;
    setRewindBusy(true);
    try {
      await window.eidosRuntime.rewindCheckpoint(currentSessionId, checkpointToRewind.id, crypto.randomUUID());
      setCheckpointToRewind(undefined);
      gitReviewActions.refresh();
      void sessionActions.refreshCompletedSession(currentSessionId);
      showToast(t("已回退工作区到指定检查点。"), "info", 3000);
    } catch (cause: unknown) {
      showToast(userFacingError(cause), "error");
    } finally {
      setRewindBusy(false);
    }
  }, [checkpointToRewind, currentSessionId, gitReviewActions, sessionActions, showToast]);
  const handleAdoptReviewFinding = useCallback((finding: StructuredReviewFinding) => {
    const prompt = [
      t("请修复以下代码审阅问题（`{{path}}:{{line}}`）：", { path: finding.path, line: finding.line }),
      `[${finding.severity}] ${finding.title}`,
      ...(finding.body ? [finding.body] : []),
      ...(finding.suggestion ? ["", t("建议修改："), finding.suggestion] : []),
    ].join("\n");
    void handleReviewFeedback(prompt);
  }, [handleReviewFeedback]);
  const handleAddReviewFindingComment = useCallback((finding: StructuredReviewFinding) => {
    if (!currentSessionId || isDraft || typeof window.eidosRuntime?.readSessionGitDiff !== "function" || typeof window.eidosRuntime?.createReviewComment !== "function") {
      return;
    }
    void window.eidosRuntime.readSessionGitDiff(currentSessionId, "head", finding.path)
      .then((diff) => window.eidosRuntime.createReviewComment(
        currentSessionId,
        {
          commentId: crypto.randomUUID(),
          path: finding.path,
          scope: "head",
          side: "new",
          line: finding.line,
          body: `[${finding.severity}] ${finding.title}${finding.body ? `\n${finding.body}` : ""}`,
          baseHead: diff.head,
          diffHash: diff.diffHash,
        },
        crypto.randomUUID(),
      ))
      .then(() => {
        gitReviewActions.refresh();
        showToast(t("已添加到 {{path}}:{{line}} 的审阅评论。", { path: finding.path, line: finding.line }), "info", 2500);
      })
      .catch((cause: unknown) => {
        showToast(userFacingError(cause), "error", 3500);
      });
  }, [currentSessionId, isDraft, gitReviewActions, showToast]);
  const sessionHasGitRepositories = sessionHasGit || Boolean(currentSnapshot?.session.roots?.some((root) => root.repositoryRoot));
  const sessionBranch = gitReviewState.status?.branch ?? sessionWorktree?.branch ?? null;
  const handoffBusy = Boolean(snapshot && sessionState.pending.handoffSessionId === snapshot.session.id);
  const restoreBusy = Boolean(snapshot && sessionState.pending.restoringWorktreeSessionId === snapshot.session.id);
  const worktreeRestoreRequired = currentSnapshot?.session.executionMode === "worktree"
    && currentSnapshot.session.worktreeRestoreAvailable === true;
  const executionKey = currentSnapshot
    ? [
        currentSnapshot.session.id,
        currentSnapshot.session.executionMode ?? "local",
        currentSnapshot.session.associatedWorktreeId ?? "workspace",
        currentSnapshot.session.worktree?.state ?? "available",
        currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot,
      ].join(":")
    : "empty";
  const availableTools = useMemo<WorkspaceToolKind[]>(() => currentSnapshot
    ? [
        ...(agents.state?.agents?.length ? ["agent" as const] : []),
        ...(backgroundTasks.list?.tasks.length ? ["tasks" as const] : []),
        ...(teams.team ? ["team" as const] : []),
        ...(sessionHasGitRepositories ? ["review" as const] : []),
        ...(sessionHasProject || Boolean(currentSnapshot.session.workspaceRoot) ? ["terminal" as const] : []),
        ...(sessionHasProject ? ["files" as const] : []),
        "browser",
      ]
    : [], [currentSnapshot, agents.state?.agents?.length, backgroundTasks.list?.tasks.length, teams.team, sessionHasGitRepositories, sessionHasProject]);

  useEffect(() => {
    setEnvironmentPopoverOpen(false);

    const closeOnPointerDown = (event: PointerEvent) => {
      const details = environmentPopoverRef.current;
      if (!details) return;
      if (event.target instanceof Node && details.contains(event.target)) return;
      details.open = false;
      setEnvironmentPopoverOpen(false);
    };
    const closeOnKeyDown = (event: KeyboardEvent) => {
      const details = environmentPopoverRef.current;
      if (event.key === "Escape" && details) {
        details.open = false;
        setEnvironmentPopoverOpen(false);
      }
    };

    window.addEventListener("pointerdown", closeOnPointerDown);
    window.addEventListener("keydown", closeOnKeyDown);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown);
      window.removeEventListener("keydown", closeOnKeyDown);
    };
  }, [executionKey, sessionHasProject]);

  useEffect(() => {
    setReviewRequest(undefined);
    setWorkflowOpenRequest(0);
  }, [currentSnapshot?.session.id]);

  function getSidebarResizeBounds(): { min: number; max: number } {
    const workbenchWidth = workbenchRef.current?.getBoundingClientRect().width || window.innerWidth;
    const availableMax = workbenchWidth > 0
      ? Math.max(SIDEBAR_MIN_WIDTH, workbenchWidth - MAIN_MIN_WIDTH)
      : SIDEBAR_MAX_WIDTH;
    const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, availableMax));
    return { min: SIDEBAR_MIN_WIDTH, max };
  }

  function clampSidebarWidth(width: number): number {
    const { min, max } = getSidebarResizeBounds();
    return Math.min(max, Math.max(min, Math.round(width)));
  }

  function getCurrentSidebarWidth(): number {
    if (sidebarWidth !== undefined) return clampSidebarWidth(sidebarWidth);
    const sidebar = workbenchRef.current?.querySelector<HTMLElement>(".sidebar");
    const measured = sidebar?.getBoundingClientRect().width ?? 0;
    return clampSidebarWidth(measured || SIDEBAR_DEFAULT_WIDTH);
  }

  function persistSidebarWidth(width: number | undefined): void {
    try {
      if (width === undefined) {
        window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      } else {
        window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
      }
    } catch {
      // ignore storage errors
    }
  }

  function handleSidebarResizePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!sidebarOpen || settingsOpen || automationsOpen) return;
    const startWidth = getCurrentSidebarWidth();
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      latestWidth: startWidth,
    };
    setSidebarResizing(true);
    workbenchRef.current?.classList.add("workbench--sidebar-resizing");
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function handleSidebarResizePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = sidebarResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const nextWidth = clampSidebarWidth(drag.startWidth + (event.clientX - drag.startX));
    drag.latestWidth = nextWidth;
    setSidebarWidth(nextWidth);
  }

  function finishSidebarResize(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = sidebarResizeRef.current;
    if (drag?.pointerId === event.pointerId) {
      sidebarResizeRef.current = undefined;
      setSidebarResizing(false);
      workbenchRef.current?.classList.remove("workbench--sidebar-resizing");
      if (drag.latestWidth !== drag.startWidth || sidebarWidth !== undefined) {
        persistSidebarWidth(drag.latestWidth);
      }
    }
  }

  function handleSidebarResizeDoubleClick(): void {
    setSidebarWidth(undefined);
    persistSidebarWidth(undefined);
  }

  function handleSidebarResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = clampSidebarWidth(getCurrentSidebarWidth() + 16);
      setSidebarWidth(next);
      persistSidebarWidth(next);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const next = clampSidebarWidth(getCurrentSidebarWidth() - 16);
      setSidebarWidth(next);
      persistSidebarWidth(next);
    } else if (event.key === "Home") {
      event.preventDefault();
      const next = getSidebarResizeBounds().min;
      setSidebarWidth(next);
      persistSidebarWidth(next);
    } else if (event.key === "End") {
      event.preventDefault();
      const next = getSidebarResizeBounds().max;
      setSidebarWidth(next);
      persistSidebarWidth(next);
    }
  }

  function getDockResizeBounds(): { min: number; max: number } {
    const bodyWidth = workspaceBodyRef.current?.getBoundingClientRect().width || window.innerWidth;
    const availableWidth = Math.max(MAIN_MIN_WIDTH, bodyWidth - MAIN_MIN_WIDTH);
    const min = Math.min(DOCK_MIN_WIDTH, availableWidth);
    const max = Math.max(min, Math.min(availableWidth, Math.round(bodyWidth * 0.62)));
    return { min, max };
  }

  function clampDockWidth(width: number): number {
    const { min, max } = getDockResizeBounds();
    return Math.min(max, Math.max(min, Math.round(width)));
  }

  function getCurrentDockWidth(): number {
    if (dockWidth !== undefined) return dockWidth;
    const dock = workspaceBodyRef.current?.querySelector<HTMLElement>(".workspace-dock");
    const measured = dock?.getBoundingClientRect().width ?? 0;
    return clampDockWidth(measured || DOCK_MIN_WIDTH);
  }

  function adjustDockWidth(delta: number): void {
    setDockWidth(clampDockWidth(getCurrentDockWidth() + delta));
  }

  function handleDockResizePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (dockExpanded) return;
    workspaceBodyRef.current?.classList.add("workspace-body--resizing");
    dockResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: getCurrentDockWidth(),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function handleDockResizePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = dockResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setDockWidth(clampDockWidth(drag.startWidth - (event.clientX - drag.startX)));
  }

  function finishDockResize(event: ReactPointerEvent<HTMLDivElement>): void {
    if (dockResizeRef.current?.pointerId === event.pointerId) {
      dockResizeRef.current = undefined;
      workspaceBodyRef.current?.classList.remove("workspace-body--resizing");
    }
  }

  function handleDockResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      adjustDockWidth(16);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      adjustDockWidth(-16);
    } else if (event.key === "Home") {
      event.preventDefault();
      setDockWidth(getDockResizeBounds().min);
    } else if (event.key === "End") {
      event.preventDefault();
      setDockWidth(getDockResizeBounds().max);
    }
  }

  const openTool = useCallback((tool: WorkspaceToolKind): string | undefined => {
    if (!availableTools.includes(tool)) return;
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);
    let seq = dockSeqBySessionRef.current[dockSessionKey];
    if (!seq) {
      seq = { terminal: 0, browser: 0 };
      dockSeqBySessionRef.current[dockSessionKey] = seq;
    }
    const tab: WorkspaceTab = tool === "terminal"
      ? (() => {
          const index = ++seq.terminal;
          return { id: `terminal-${index}`, kind: tool, title: t("终端 {{index}}", { index }) };
        })()
      : tool === "browser"
        ? (() => {
            const index = ++seq.browser;
            return { id: `browser-${index}`, kind: tool, title: index === 1 ? t("新标签页") : t("新标签页 {{index}}", { index }) };
          })()
        : { id: tool, kind: tool };
    updateSessionDock(dockSessionKey, (previous) => {
      const existing = tool === "terminal" || tool === "browser"
        ? undefined
        : previous.openTabs.find((entry) => entry.id === tool || (entry.kind === tool && !entry.id.startsWith("agent-")));
      if (existing) {
        return { ...previous, activeTabId: existing.id, dockOpen: true };
      }
      const alreadyHas = previous.openTabs.some((entry) => entry.id === tab.id);
      return {
        ...previous,
        openTabs: alreadyHas ? previous.openTabs : [...previous.openTabs, tab],
        activeTabId: tab.id,
        dockOpen: true,
      };
    });
    return tab.id;
  }, [availableTools, dockSessionKey, updateSessionDock]);

  // The team appears only after the lead's resumed team_propose commits it; open
  // its panel then, once, for the Session whose roster the user just confirmed.
  const rosterConfirmed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!teams.team || rosterConfirmed.current !== teams.team.leadSessionId || !availableTools.includes("team")) return;
    rosterConfirmed.current = undefined;
    openTool("team");
  }, [teams.team, availableTools, openTool]);

  const openAgentList = useCallback((): void => {
    if (!currentSnapshot) return;
    const existing = openTabs.find((tab) => tab.id === "agent");
    if (!existing) {
      setOpenTabs((current) => [...current, { id: "agent", kind: "agent", title: t("智能体") }]);
    }
    setActiveTabId("agent");
    setDockOpen(true);
  }, [currentSnapshot, openTabs]);

  const openBackgroundTask = useCallback((toolCallId?: string): void => {
    if (!currentSnapshot) return;
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);
    setBackgroundTaskId(toolCallId);
    setOpenTabs((tabs) => tabs.some((tab) => tab.id === "tasks") ? tabs : [...tabs, { id: "tasks", kind: "tasks", title: t("后台任务") }]);
    setActiveTabId("tasks");
    setDockOpen(true);
  }, [currentSnapshot]);

  const moveShellToBackground = useCallback(async (runId: string, toolCallId: string): Promise<void> => {
    if (typeof window.eidosRuntime?.moveShellToBackground !== "function") return;
    try {
      await window.eidosRuntime.moveShellToBackground(runId, toolCallId);
    } catch (cause) {
      // A command that already returned updates its row on its own.
      if (runtimeBusinessCode(cause) !== "RESOURCE_NOT_FOUND") showToast(t("无法转入后台：{{userFacingError}}", { userFacingError: userFacingError(cause) }), "error");
    }
  }, [showToast]);

  const openAgent = useCallback((agent: AgentSummary): void => {
    if (!currentSnapshot || !agents.state?.agents?.some((entry) => entry.id === agent.id)) return;
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);
    const id = `agent-${agent.id}`;
    setOpenTabs((tabs) => tabs.some((tab) => tab.id === id) ? tabs : [...tabs, { id, kind: "agent", title: agent.taskName }]);
    setActiveTabId(id);
    setDockOpen(true);
  }, [agents.state?.agents, currentSnapshot]);

  const handleOpenSubagent = useCallback((target?: { id?: string | undefined; taskName?: string | undefined }): void => {
    if (!currentSnapshot) return;
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);

    const allAgents = agents.state?.agents ?? [];
    const matched = target?.id
      ? allAgents.find((entry) => entry.id === target.id)
      : target?.taskName
        ? allAgents.find((entry) => entry.taskName === target.taskName)
        : undefined;

    if (matched) {
      openAgent(matched);
    } else if (target?.id) {
      const id = `agent-${target.id}`;
      const title = target.taskName || t("智能体", { context: "single" });
      setOpenTabs((tabs) => tabs.some((tab) => tab.id === id) ? tabs : [...tabs, { id, kind: "agent", title }]);
      setActiveTabId(id);
      setDockOpen(true);
    } else {
      openAgentList();
    }
  }, [agents.state?.agents, currentSnapshot, openAgent, openAgentList]);

  function handleOpenBrowser(url: string): void {
    const browserId = openTool("browser");
    if (!browserId) return;
    setBrowserRequest({ browserId, url, id: ++fileOpenSequenceRef.current });
  }

  function handleOpenReview(request: { runId: string; path?: string; itemId?: string }): void {
    if (!currentSnapshot) return;
    setOpenTabs((tabs) => tabs.some((tab) => tab.kind === "text-review") ? tabs : [...tabs, { id: "text-review", kind: "text-review" }]);
    setActiveTabId("text-review");
    setDockOpen(true);
    setReviewRequest({ ...request, requestId: ++fileOpenSequenceRef.current });
  }

  const handleOpenPlan = useCallback((): void => {
    if (!currentSnapshot) return;
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);
    setOpenTabs((tabs) => tabs.some((tab) => tab.kind === "plan") ? tabs : [...tabs, { id: "plan", kind: "plan", title: t("计划") }]);
    setActiveTabId("plan");
    setDockOpen(true);
  }, [currentSnapshot]);

  async function handleOpenExternal(path: string): Promise<void> {
    if (!currentSnapshot) return;
    const selected = currentSnapshot.session.roots?.find((root) => isPathWithinRoot(path, root.path));
    const root = selected?.path ?? currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot;
    const resolved = artifactPath(path, root, undefined, true);
    if (!resolved) throw new Error(t("文件不在当前工作区内。"));
    await window.eidosRuntime.openWorkspacePathInEditor(currentSnapshot.session.id, resolved, selected?.id);
  }

  async function handleShowInFinder(path: string): Promise<void> {
    if (!currentSnapshot) return;
    const selected = currentSnapshot.session.roots?.find((root) => isPathWithinRoot(path, root.path));
    const root = selected?.path ?? currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot;
    const resolved = artifactPath(path, root, undefined, true);
    if (!resolved) throw new Error(t("文件不在当前工作区内。"));
    await window.eidosRuntime.showItemInFolder(joinWorkspacePath(root, resolved));
  }

  const openFileTabInDock = useCallback((path: string, rootId?: string): void => {
    if (!availableTools.includes("files")) return;
    const id = rootId ? `file:${rootId}:${path}` : `file:${path}`;
    const title = pathBasename(path) || path;
    updateSessionDock(dockSessionKey, (previous) => {
      const existing = previous.openTabs.find((entry) => entry.id === id);
      if (existing) {
        return { ...previous, activeTabId: existing.id, dockOpen: true };
      }
      const nextTab: WorkspaceTab = {
        id,
        kind: "files",
        title,
        filePath: path,
        ...(rootId ? { rootId } : {}),
      };
      const placeholderIndex = previous.openTabs.findIndex(
        (entry) => entry.kind === "files" && !entry.filePath,
      );
      if (placeholderIndex >= 0) {
        const nextTabs = [...previous.openTabs];
        nextTabs[placeholderIndex] = nextTab;
        return { ...previous, openTabs: nextTabs, activeTabId: id, dockOpen: true };
      }
      let insertAt = 0;
      for (let index = 0; index < previous.openTabs.length; index += 1) {
        if (previous.openTabs[index]?.kind === "files") insertAt = index + 1;
      }
      const nextTabs = [
        ...previous.openTabs.slice(0, insertAt),
        nextTab,
        ...previous.openTabs.slice(insertAt),
      ];
      return { ...previous, openTabs: nextTabs, activeTabId: id, dockOpen: true };
    });
  }, [availableTools, dockSessionKey, updateSessionDock]);

  const handleOpenFileInDock = useCallback((path: string, position?: WorkspaceFilePosition): void => {
    if (!currentSnapshot) return;
    const selected = currentSnapshot.session.roots?.find((root) => root.id === position?.rootId)
      ?? currentSnapshot.session.roots?.find((root) => isPathWithinRoot(path, root.path));
    const root = selected?.path ?? currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot;
    const resolved = artifactPath(path, root, undefined, true);
    if (!resolved) return;
    openFileTabInDock(resolved, selected?.id);
    setExplorerOpenRequest({
      path: resolved,
      ...(selected ? { rootId: selected.id } : {}),
      requestId: ++fileOpenSequenceRef.current,
      ...(position?.line === undefined ? {} : { line: position.line }),
      ...(position?.column === undefined ? {} : { column: position.column }),
    });
  }, [currentSnapshot, openFileTabInDock]);

  const changedFileSet = useMemo(
    () => new Set(gitReviewState.summary?.changedFiles ?? []),
    [gitReviewState.summary?.changedFiles],
  );

  const decoratedOpenTabs = useMemo(() => (
    changedFileSet.size === 0
      ? openTabs
      : openTabs.map((tab) => (
          tab.kind === "files" && tab.filePath
            ? { ...tab, modified: changedFileSet.has(tab.filePath) }
            : tab
        ))
  ), [changedFileSet, openTabs]);

  const readExplorerFileDiff = useCallback((
    sid: string,
    filePath: string,
    rootId?: string,
  ) => {
    if (rootId && currentSnapshot?.session.roots && currentSnapshot.session.roots.length > 1) {
      return gitWorkspaceClient(
        rootId,
        undefined,
        currentSnapshot.session.project?.id,
      ).readSessionGitDiff(sid, "head", filePath);
    }
    return window.eidosRuntime.readSessionGitDiff(sid, "head", filePath);
  }, [currentSnapshot?.session.project?.id, currentSnapshot?.session.roots]);

  function toggleDock(): void {
    if (dockOpen) {
      setDockOpen(false);
      setDockExpanded(false);
      return;
    }
    setDockOpen(true);
  }

  const closeTab = useCallback((tabId: string): void => {
    if (browserRequest?.browserId === tabId) setBrowserRequest(undefined);
    if (tabId.startsWith("terminal-") && dockSessionKey !== "__none__") {
      disposeTerminal(`${dockSessionKey}:${tabId}`);
    }
    updateSessionDock(dockSessionKey, (previous) => {
      const index = previous.openTabs.findIndex((tab) => tab.id === tabId);
      const next = previous.openTabs.filter((tab) => tab.id !== tabId);
      if (next.length === 0) {
        return {
          ...previous,
          openTabs: next,
          activeTabId: undefined,
          dockOpen: false,
          dockExpanded: false,
        };
      }
      return {
        ...previous,
        openTabs: next,
        activeTabId: previous.activeTabId === tabId
          ? next[Math.min(index, next.length - 1)]?.id
          : previous.activeTabId,
      };
    });
  }, [browserRequest?.browserId, dockSessionKey, updateSessionDock]);

  function openGitWorkflow(): void {
    if (environmentPopoverRef.current) environmentPopoverRef.current.open = false;
    setEnvironmentPopoverOpen(false);
    setWorkflowOpenRequest((request) => request + 1);
  }

  const isRenamingThisSession = Boolean(snapshot && renamingSessionId === snapshot.session.id);

  const sidebarDisabled =
    sessionState.pending.creatingSession === true
    || handoffBusy
    || !isStorageReady;

  const workspaceEnvironment = currentSnapshot && !isDraft && availableTools.length > 0 ? (
    <EnvironmentPopover
      key={executionKey}
      popoverRef={environmentPopoverRef}
      open={environmentPopoverOpen}
      onToggle={() => setEnvironmentPopoverOpen((open) => !open)}
      pendingAgentApprovals={pendingAgentApprovals}
      outputArtifacts={outputArtifacts}
      outputLoading={completeSessionItems.loading}
      outputError={completeSessionItems.error}
      plans={planning.state?.plans ?? []}
      onOpenPlan={handleOpenPlan}
      agents={feedAgents}
      agentsError={agents.error || undefined}
      backgroundTasks={backgroundTasks.list?.tasks ?? []}
      onOpenBackgroundTask={openBackgroundTask}
      agentApprovalCounts={agentApprovalCounts}
      models={feedModels}
      onOpenAgent={openAgent}
      hasGit={sessionHasGit}
      gitWorkflowBusy={gitCommitJobs.active(currentSnapshot.session.id) !== undefined}
      isLocal={sessionIsLocal}
      branch={sessionBranch}
      head={gitReviewState.status?.head}
      compareRef={gitReviewState.summary?.compareRef ?? gitReviewState.status?.baseRef ?? "HEAD"}
      additions={gitReviewState.summary?.additions ?? 0}
      deletions={gitReviewState.summary?.deletions ?? 0}
      conflictCount={gitReviewState.status?.conflictCount ?? 0}
      handoffDisabled={Boolean(activeRun) || handoffBusy}
      handoffBusy={handoffBusy}
      onHandoff={() => setHandoffSessionId(snapshot!.session.id)}
      onOpenReview={() => openTool("review")}
      onOpenGitWorkflow={openGitWorkflow}
    />
  ) : null;

  const workspaceToggle = availableTools.length > 0
    ? <WorkspaceDockToggle open={dockOpen} onClick={toggleDock} />
    : null;

  // The sidebar is memoized; its handlers forward to the latest AppShell
  // functions so streaming deltas in the current Session do not re-render it.
  const sidebarHandlers = useStableHandlers({
    onSearch: () => setSearchMode("global"),
    onSetPinned: (target: Parameters<typeof sidebarPins.setPinned>[0], pinned: boolean) => {
      void sidebarPins.setPinned(target, pinned);
    },
    onCreate: () => { setAutomationsOpen(false); handleCreateSession(); },
    onCreateInProject: (workspaceRoot: string) => handleCreateInProject(workspaceRoot),
    onCreateInProjectById: (id: string) => handleCreateSession(sessionState.projects.find((project) => project.id === id)),
    onEditProject: (project: Project) => { void handleEditProject(project); },
    onSelect: (session: Session) => { setAutomationsOpen(false); void handleSelectSession(session); },
    onRename: (session: Session) => { void beginRename(session); },
    onDelete: (session: Session) => requestDeleteSession(session),
    onDeleteProject: (project: Project) => requestDeleteProject(project),
    onShowInFinder: (project: Project) => {
      void window.eidosRuntime.showItemInFolder(project.workspaceRoot).catch(() => undefined);
    },
    onOpenSettings: () => {
      setAutomationsOpen(false);
      setSettingsCategory("model");
      setSettingsOpen(true);
      setDockOpen(false);
      setDockExpanded(false);
      setRenamingSessionId(undefined);
    },
    onOpenAutomations: () => {
      setAutomationDetailId(undefined); setAutomationsOpen(true); setSettingsOpen(false); setDockOpen(false); setDockExpanded(false);
    },
    onOpenAutomation: (id: string) => {
      setAutomationDetailId(id); setAutomationsOpen(true); setSettingsOpen(false); setDockOpen(false); setDockExpanded(false);
    },
    onGoBack: () => handleGoBack(),
    onGoForward: () => handleGoForward(),
  });
  const sidebarFooterAccessory = useMemo(() => <AppUpdateIndicator />, []);
  const sidebarNavigationSlot = useMemo(() => (
    <NavigationControls
      sidebarOpen={sidebarOpen}
      canGoBack={canGoBack}
      canGoForward={canGoForward}
      onToggleSidebar={toggleSidebar}
      onGoBack={sidebarHandlers.onGoBack}
      onGoForward={sidebarHandlers.onGoForward}
      showTrafficSpacer={true}
    />
  ), [sidebarOpen, canGoBack, canGoForward, toggleSidebar, sidebarHandlers]);
  const mcpPluginNames = useMemo(
    () => new Map(extensionState.plugins.map((plugin) => [plugin.id, plugin.name] as const)),
    [extensionState.plugins],
  );


  const handleOpenModelSettings = useCallback(() => {
    setAutomationsOpen(false);
    setSettingsCategory("model");
    setSettingsOpen(true);
    setDockOpen(false);
    setDockExpanded(false);
  }, [setDockOpen, setDockExpanded]);
  const artifactHandlers = useStableHandlers({
    openFile: (path: string, position?: WorkspaceFilePosition) => handleOpenFileInDock(path, position),
    openBrowser: (url: string) => handleOpenBrowser(url),
    openExternal: (path: string) => handleOpenExternal(path),
    openReview: (request: { runId: string; path?: string; itemId?: string }) => handleOpenReview(request),
    showInFinder: (path: string) => handleShowInFinder(path),
    showToast: (message: string, type?: ToastType, duration?: number) => showToast(message, type, duration),
  });
  const artifactExecutionRoot = currentSnapshot
    ? (currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot)
    : undefined;
  const artifactValue = useMemo(() => (
    currentSnapshot && artifactExecutionRoot !== undefined
      ? {
          sessionId: currentSnapshot.session.id,
          roots: currentSnapshot.session.roots,
          executionRoot: artifactExecutionRoot,
          ...(currentSnapshot.session.project?.id
            ? { projectId: currentSnapshot.session.project.id }
            : {}),
          ...artifactHandlers,
        }
      : undefined
  ), [
    currentSnapshot?.session.id,
    currentSnapshot?.session.roots,
    artifactExecutionRoot,
    currentSnapshot?.session.project?.id,
    artifactHandlers,
  ]);
  const inputWorkspaceRoots = useMemo(
    () => currentSnapshot?.session.roots?.map((root) => root.path),
    [currentSnapshot?.session.roots],
  );
  const handleInputSettings = useCallback((section?: string) => {
    if (section === "memory") showGlobalMemory();
    setSettingsCategory(section === "agents" ? "agents" : section === "mcp" ? "mcp" : section === "skills" ? "skills"
      : section === "memory" ? "memory" : "plugins");
    setSettingsOpen(true);
    setDockOpen(false);
  }, [setDockOpen]);
  const handleInputNavigateToSession = useCallback((target: string) => {
    if (settingsOpen) setSettingsOpen(false);
    navHistoryActions.navigateTo(target);
    handleNavigateToSession(target);
  }, [settingsOpen, navHistoryActions, handleNavigateToSession]);

  const inputContextActionsRef = useRef<InputContextActions | null>(null);
  const [composerEditorMounted, setComposerEditorMounted] = useState(false);
  const composerSubmitting = runState.isSubmitting || goals.busy || sessionState.pending.creatingSession === true
    || Boolean(startingDraftId) || draftGit.switchBusy || handoffBusy || restoreBusy;
  const canReferenceInComposer = composerEditorMounted && !settingsOpen && !automationsOpen
    && runState.draftReady && isStorageReady && !composerSubmitting;
  const handleReferenceSession = useCallback((session: Session) => {
    void inputContextActionsRef.current?.add({ kind: "history", source: session.id });
  }, []);

  return (
    <GitCommitJobsContext.Provider value={gitCommitJobs}>
    <McpPluginNamesContext.Provider value={mcpPluginNames}>
    <ArtifactProvider value={artifactValue}>
    <InputContextProvider ready={runState.draftReady && isStorageReady} sessionId={currentSnapshot?.session.id} workspaceRoot={currentSnapshot?.session.roots?.[0]?.path ?? currentSnapshot?.session.worktree?.worktreeRoot ?? currentSnapshot?.session.workspaceRoot}
      workspaceRevision={draftGitRevision}
      workspaceRoots={inputWorkspaceRoots}
      projectId={sessionProject?.id}
      currentText={runState.input}
      currentReferences={runState.references}
      onAdd={runActions.addReference} onReplace={runActions.replaceReference} onInsert={runActions.insertReference} onPasteQuery={runActions.pasteDraftContent} onSettings={handleInputSettings}
      onNavigateToSession={handleInputNavigateToSession}
      actionsRef={inputContextActionsRef}
      onEditorMountedChange={setComposerEditorMounted}>
    <main
      ref={workbenchRef}
      className={`workbench${sidebarOpen && !settingsOpen && !automationsOpen ? "" : " workbench--sidebar-collapsed"}${sidebarResizing ? " workbench--sidebar-resizing" : ""}${settingsOpen ? " workbench--settings" : ""}${automationsOpen ? " workbench--settings workbench--automations" : ""}`}
      style={sidebarWidth === undefined ? undefined : {
        "--sidebar-width": `${clampSidebarWidth(sidebarWidth)}px`,
      } as CSSProperties}
    >
      <ToastContainer toasts={toasts} onDismiss={dismissToast} portal={false} />
      <SessionSidebar
        onSearch={sidebarHandlers.onSearch}
        collapsed={!sidebarOpen || settingsOpen || automationsOpen}
        sessions={sidebarSessions}
        personalSelected={personalOpen}
        personalAttention={personal.attention}
        onOpenPersonal={() => {
          setSearchMode(undefined);
          setSettingsOpen(false);
          setAutomationsOpen(false);
          navHistoryActions.navigateTo(PERSONAL);
        }}
        projects={sessionState.projects}
        pins={sidebarPins.pins}
        pinningDisabled={!sidebarPins.loaded || !isStorageReady}
        pendingPinTargets={sidebarPins.pending}
        onSetPinned={sidebarHandlers.onSetPinned}
        selectedId={personalOpen ? undefined : sessionState.navigationSessionId ?? currentSnapshot?.session.id}
        disabled={sidebarDisabled}
        readCompletedSessions={sessionState.readCompletedSessions}
        runtimePresentation={runtimePresentation}
        isSelectingSessionId={sessionState.pending.selectingSessionId}
        gitStatusBySessionId={gitReviewState.statusBySessionId}
        onEnsureSessionGitStatus={gitReviewActions.ensureSessionStatus}
        onCreate={sidebarHandlers.onCreate}
        onCreateInProject={sidebarHandlers.onCreateInProject}
        onCreateInProjectById={sidebarHandlers.onCreateInProjectById}
        onEditProject={sidebarHandlers.onEditProject}
        onSelect={sidebarHandlers.onSelect}
        onRename={sidebarHandlers.onRename}
        onDelete={sidebarHandlers.onDelete}
        onDeleteProject={sidebarHandlers.onDeleteProject}
        onShowInFinder={sidebarHandlers.onShowInFinder}
        onOpenSettings={sidebarHandlers.onOpenSettings}
        onOpenAutomations={sidebarHandlers.onOpenAutomations}
        onOpenAutomation={sidebarHandlers.onOpenAutomation}
        canReferenceSession={canReferenceInComposer}
        onReferenceSession={handleReferenceSession}
        navigationSlot={sidebarNavigationSlot}
        footerAccessory={sidebarFooterAccessory}
      />
      {sidebarOpen && !settingsOpen && !automationsOpen && (
        <div
          className={`sidebar-resize-handle${sidebarResizing ? " is-resizing" : ""}`}
          role="separator"
          aria-label={t("调整侧边栏宽度")}
          aria-orientation="vertical"
          aria-valuemin={getSidebarResizeBounds().min}
          aria-valuemax={getSidebarResizeBounds().max}
          aria-valuenow={getCurrentSidebarWidth()}
          tabIndex={0}
          onPointerDown={handleSidebarResizePointerDown}
          onPointerMove={handleSidebarResizePointerMove}
          onPointerUp={finishSidebarResize}
          onPointerCancel={finishSidebarResize}
          onDoubleClick={handleSidebarResizeDoubleClick}
          onKeyDown={handleSidebarResizeKeyDown}
        />
      )}

      {searchMode === "global" && <ChatSearch key="global-search" mode="global" onClear={clearSearchTarget} projects={sessionState.projects} sessions={sessionState.sessions} onClose={() => { setSearchMode(undefined); setSearchTarget(undefined); }} onSelect={handleSearchSelect} />}
      <section ref={workspaceRef} className="workspace" aria-label={t("Agent 工作区")} tabIndex={-1}>
        {runtimeStatus.state !== "ready" && (
          <div
            className="worktree-restore-banner runtime-recovery-banner"
            role={runtimeStatus.state === "error" ? "alert" : "status"}
          >
            <span>
              {runtimeStatus.state === "error"
                ? t("Runtime 异常中断：{{description}}", { description: runtimePresentation.description ?? runtimeStatus.message })
                : t("Runtime 正在重新启动，恢复后将自动同步状态…")}
            </span>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              {runtimeStatus.state === "error" && (
                <Button
                  variant="primary"
                  size="small"
                  loading={runtime.restarting}
                  onClick={() => void runtime.restartRuntime()}
                >
                  {runtime.restarting ? t("正在重新启动…") : t("重新启动 Runtime")}
                </Button>
              )}
              <Button
                variant="secondary"
                size="small"
                onClick={() => void window.eidosRuntime?.exportDiagnostics?.()}
              >
                {t("导出诊断包")}
              </Button>
            </div>
          </div>
        )}
        {!personalOpen && currentSnapshot?.session.worktreeRestoreAvailable === true && !isDraft && (
          <div className="worktree-restore-banner" role="status">
            <span>{t("本地工作树已清理，以释放磁盘空间")}</span>
            <Button
              variant="secondary"
              size="small"
              disabled={restoreBusy}
              loading={restoreBusy}
              onClick={() => void sessionActions.restoreWorktree(snapshot!.session.id)}
            >
              {t("恢复工作树")}
            </Button>
          </div>
        )}

        {automationsOpen ? (
          <AutomationPage
            initialAutomationId={automationDetailId}
            projects={sessionState.projects}
            sessions={sessionState.sessions}
            models={modelState.list?.models ?? []}
            currentSessionId={isDraft ? undefined : currentSnapshot?.session.id}
            currentProjectId={currentSnapshot?.session.project?.id}
            onClose={() => setAutomationsOpen(false)}
            onOpenSession={(id) => { setAutomationsOpen(false); handleNavigateToSession(id); }}
            runtimeVersion={runtimeStatus.state === "ready" ? runtimeStatus.runtimeVersion : "0.x"}
            onShowToast={showToast}
          />
        ) : settingsOpen ? (
          <SettingsPage
            initialCategory={settingsCategory}
            sessionId={sessionState.snapshot?.session.id}
            onOpenMemorySource={(id) => {
              const source = sessionState.sessions.find((session) => session.id === id);
              if (source) {setSettingsOpen(false); void handleSelectSession(source);}
            }}
            onTidyMemory={({ projectId, scope }) => {
              const project = projectId ? sessionState.projects.find((item) => item.id === projectId) : null;
              if (projectId && !project) return;
              setSettingsOpen(false);
              setAutomationsOpen(false);
              navHistoryActions.navigateTo("draft");
              const draftId = sessionActions.startDraft(project);
              runActions.setInputForSession(draftId, memoryTidyPrompt(scope === "global" ? "global" : project ? "project" : "global"));
              requestAnimationFrame(() => composerRef.current?.focus());
            }}
            runtime={runtimeStatus}
            onShowToast={showToast}
            modelList={modelState.list}
            modelLoading={modelState.loading}
            modelError={modelState.error}
            plugins={extensionState.plugins}
            skills={extensionState.skills}
            mcpServers={extensionState.mcpServers}
            extensionError={extensionState.error}
            pendingAction={extensionState.pendingAction}
            pendingSkillIds={extensionState.pendingSkillIds}
            hasBlockingModal={hasBlockingModal}
            onClose={() => setSettingsOpen(false)}
            onModelsChanged={() => modelActions.load()}
            onImportPlugin={() => extensionActions.importPlugin()}
            onInstallBuiltinPlugin={(pluginId) => extensionActions.installBuiltinPlugin(pluginId)}
            onExtensionsChanged={() => extensionActions.load()}
            onTogglePlugin={(id, enabled) => extensionActions.setPluginEnabled(id, enabled)}
            onTrustPluginHooks={(id, hash, trusted) => extensionActions.setPluginHookTrust(id, hash, trusted)}
            onActivatePlugin={(id, hash) => extensionActions.activatePlugin(id, hash)}
            onRemovePlugin={(id) => extensionActions.removePlugin(id)}
            onToggleSkill={(id, enabled) => extensionActions.setSkillEnabled(id, enabled)}
            onRemoveSkill={(id) => extensionActions.removeSkill(id)}
            onToggleMcp={(pId, sId, enabled) => extensionActions.setMcpEnabled(pId, sId, enabled)}
            onCreateMcp={(input) => extensionActions.createMcpServer(input)}
            onUpdateMcp={(input) => extensionActions.updateMcpServer(input)}
            onRemoveMcp={(serverId) => extensionActions.removeMcpServer(serverId)}
          />
        ) : personalOpen ? (
          <PersonalPage controller={personal} ready={runtimeStatus.state === "ready" && isStorageReady}
            model={modelState} models={modelActions} projects={sessionState.projects} sessions={sessionState.sessions}
            approval={approvalState} approvals={approvalActions}
            openSession={(id) => {
              navHistoryActions.navigateTo(id);
              handleNavigateToSession(id);
            }}
            onOpenAutomation={sidebarHandlers.onOpenAutomation}
            settings={handleInputSettings} modelSettings={handleOpenModelSettings} createProject={handleOpenCreateProject} />
        ) : currentSnapshot ? (
          <>

            <div
              ref={workspaceBodyRef}
              className={`workspace-body${dockOpen ? " workspace-body--with-dock" : " workspace-body--session-centered"}${dockExpanded ? " workspace-body--expanded" : ""}`}
              style={dockWidth === undefined ? undefined : {
                "--workspace-dock-width": `${dockWidth}px`,
              } as CSSProperties}
            >
            <div className={`workspace-main-column${dockExpanded ? " workspace-main-column--hidden" : ""}`} inert={dockExpanded}>
            {searchMode === "session" && !isDraft && <ChatSearch key={currentSnapshot.session.id} mode="session" onClear={clearSearchTarget} sessionId={currentSnapshot.session.id} projects={sessionState.projects} onClose={() => { setSearchMode(undefined); setSearchTarget(undefined); }} onSelect={handleSearchSelect} />}
            <header className={`workspace-header session-header${isDraft ? " session-header--draft" : ""}`}>
              {!isDraft && (isRenamingThisSession ? (
                <form
                  className="rename-form"
                  onSubmit={(e) => { e.preventDefault(); void submitRename(); }}
                >
                  <label className="sr-only" htmlFor="session-title">{t("任务标题")}</label>
                  <input
                    id="session-title"
                    value={titleDraft}
                    autoFocus
                    onChange={(e) => setTitleDraft(e.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="small"
                    disabled={
                      sessionState.pending.renamingSessionId === snapshot!.session.id
                      || !titleDraft.trim()
                    }
                    loading={sessionState.pending.renamingSessionId === snapshot!.session.id}
                  >
                    {t("保存")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => { setRenamingSessionId(undefined); }}
                  >
                    {t("取消")}
                  </Button>
                </form>
              ) : (
                <div className="session-title-group">
                  <h1>{currentSnapshot.session.title ?? t("新会话")}</h1>
                  {!isDraft && (
                    <DropdownMenu
                      trigger="•••"
                      label={t("任务菜单")}
                      items={[
                        {
                          key: "rename",
                          label: t("编辑标题"),
                          icon: <EditIcon />,
                          onClick: () => void beginRename(currentSnapshot.session),
                        },
                        {
                          key: "delete",
                          label: t("删除任务"),
                          icon: <TrashIcon />,
                          danger: true,
                          disabled: Boolean(activeRun) || handoffBusy,
                          onClick: () => requestDeleteSession(currentSnapshot.session),
                        },
                      ]}
                    />
                  )}
                </div>
              ))}
              {workspaceToggle && (
                <div className="session-header-actions">
                  {!isDraft && <BrowserGrantIndicator sessionId={currentSnapshot.session.id} onShowToast={showToast} />}
                  {workspaceEnvironment}{!dockOpen && workspaceToggle}
                </div>
              )}
            </header>


            <div className="workspace-content">
              <div className="workspace-main">
                <InputDropZone>
                <SessionCanvas
                  sessionId={currentSnapshot.session.id}
                  projectName={currentSnapshot.session.project?.name ?? null}
                  welcome={showWelcome}
                  feed={<BackgroundTaskOpener.Provider value={openBackgroundTask}><ShellBackgroundMover.Provider value={moveShellToBackground}><ExecutionFeed
                  key={currentSnapshot.session.id}
                  searchTarget={searchTarget}
                  items={feedVisibleItems}
                  resultItems={completeSessionItems.items}
                  allRuns={completeSessionItems.runs}
                  onEnsureItemMounted={sessionActions.ensureItemLoaded}
                  contextCompactions={currentSnapshot.contextCompactions}
                  modelRetries={currentSnapshot.modelRetries}
                  goalActivities={goals.view.activities}
                  liveThinking={liveThinking}
                  liveApprovalReview={liveApprovalReview}
                  onOpenModelSettings={handleOpenModelSettings}
                  runs={feedVisibleRuns}
                  models={feedModels}
                  workspaceRoot={currentSnapshot.session.workspaceRoot}
                  responseActionState={responseActionState.responseState}
                  pendingFeedbackItemIds={responseActionState.pendingFeedbackItemIds}
                  revisionSubmitting={runState.isSubmitting}
                  approvals={feedApprovals}
                  approvalLoadError={approvalState.pendingApprovalsLoadError}
                  loadingPendingApprovals={approvalState.loadingPendingApprovals}
                  onRetryLoadPending={handleFeedRetryLoadPending}
                  onFeedback={handleFeedFeedback}
                  onFork={handleFeedFork}
                  checkpointsByRunId={checkpointsByRunId}
                  onRewindCheckpoint={!activeRun && sessionHasGit ? (checkpoint) => {
                    setCheckpointToRewind(checkpoint);
                  } : undefined}
                  onAdoptReviewFinding={!activeRun ? handleAdoptReviewFinding : undefined}
                  onAddReviewFindingComment={!isDraft && sessionHasGit ? handleAddReviewFindingComment : undefined}
                  onLoadOlder={currentSnapshot.previousItemId ? handleFeedLoadOlder : undefined}
                  loadingOlder={sessionState.pending.loadingHistorySessionId === currentSnapshot.session.id}
                  onRegenerate={handleFeedRegenerate}
                  onEditResend={handleFeedEditResend}
                  onOpenFile={handleOpenFileInDock}
                  onOpenHistoryMatch={handleOpenHistoryMatch}
                  onOpenPlan={handleOpenPlan}
                  agents={feedAgents}
                  onOpenSubagent={handleOpenSubagent}
                /></ShellBackgroundMover.Provider></BackgroundTaskOpener.Provider>}
                >

                {!isDraft && <QueuedMessages
                  key={`queue-${currentSnapshot.session.id}`}
                  sessionId={currentSnapshot.session.id}
                  activeRunId={activeRun && ["running", "waiting_approval", "waiting_input", "waiting_agents"].includes(activeRun.status) ? activeRun.id : undefined}
                  autoSteerRunId={activeRun?.status === "running" && activeRun.waitingFor === "background_tasks" ? activeRun.id : undefined}
                  ready={isStorageReady && runtimeStatus.state === "ready"}
                  onChanged={(change) => {
                    sessionActions.setSnapshot((previous) => applyQueuedRunChange(previous, change));
                    void sessionActions.refreshCompletedSession(change.sessionId);
                  }}
                  onRefresh={() => void sessionActions.refreshCompletedSession(currentSnapshot.session.id)}
                />}
                {!isDraft && <GoalPanel key={`goal-${currentSnapshot.session.id}`} view={goals.view}
                  ready={isStorageReady && runtimeStatus.state === "ready"} busy={goals.busy} error={goals.error}
                  activeRun={activeRun} onAction={(action) => void changeGoal(action)} onRefresh={() => void goals.refresh(true)} />}
                {!isDraft && <TodoTray key={`todos-${currentSnapshot.session.id}`} sessionId={currentSnapshot.session.id}
                  model={todoModel} />}
                <ComposerSlot
                  run={activeRun}
                  approval={approvals.find((a) => a.runId === activeRun?.id)}
                  pendingUserInput={planning.pendingQuestion}
                  // The lead waits in waiting_input, or stays running when it keeps a background
                  // shell; Runtime only reports a proposal while it is undecided and its Run active.
                  pendingRoster={teams.proposal && activeRun?.id === teams.proposal.runId
                    && (activeRun.status === "waiting_input" || activeRun.status === "running")
                    ? <TeamRoster key={teams.proposal.id} proposal={teams.proposal}
                        approvalMode={rosterApprovalMode}
                        modelLabel={feedModels.find((model) => model.id === activeRun.modelId)?.name ?? activeRun.modelId}
                        worktreeAvailable={sessionHasGit} busy={teams.busy} error={teams.error}
                        onDecide={(decision) => {
                          rosterConfirmed.current = decision.confirmed ? teams.proposal!.sessionId : undefined;
                          void teams.execute("team/confirmRoster", { proposalId: teams.proposal!.id, decision });
                        }} />
                    : undefined}
                  userInputReady={isStorageReady && runtimeStatus.state === "ready"}
                  onAnswerUserInput={planning.refresh}
                  respondingApprovalIds={respondingApprovalIds}
                  respondingKindByApprovalId={respondingKindByApprovalId}
                  expiredApprovalIds={approvalState.expiredApprovalIds}
                  errorsByApprovalId={errorsByApprovalId}
                  onApprove={(request) => void approvalActions.approve(request)}
                  onReject={(request, feedback) => void approvalActions.reject(request, feedback)}
                >
                <Composer
                  ref={composerRef}
                  composerMode={worktreeRestoreRequired ? "read_only" : composerMode}
                  activeRun={activeRun}
                  input={input}
                  references={runState.references}
                  onRemoveReference={runActions.removeReference}
                  onReplaceReference={(oldId, nextReference) => {
                    runActions.replaceReference(currentSnapshot.session.id, oldId, nextReference);
                  }}
                  draftReady={runState.draftReady}
                  modelList={modelState.list}
                  selectedModelId={modelState.selectedModelId}
                  workMode={workMode}
                  teamAvailable={teamAvailable}
                  onWorkModeChange={(mode) => void changeWorkMode(mode)}
                  approvalMode={approvalMode}
                  onApprovalModeChange={(mode) => {
                    if (approvalSessionId) setApprovalModes((previous) => ({
                      ...previous, [approvalSessionId]: {
                        mode,
                        ...(remoteApprovalTarget ? { remoteConnectionId: remoteApprovalTarget.id } : {}),
                      },
                    }));
                  }}
                  reasoningSelection={modelState.reasoningSelection}
                  contextUsage={contextUsageState.usage}
                  contextRunId={contextRun?.id}
                  contextDetails={contextUsageState.details}
                  showContextIndicator={Boolean(contextRun)}
                  modelConfigured={Boolean(modelState.list?.models.length)}
                  modelLoading={modelState.loading}
                  isSubmitting={composerSubmitting}
                  submitKind={runState.submitKind}
                  cancelingRunId={runState.cancelingRunId}
                  onInputChange={runActions.setInput}
                  onSubmit={handleSubmit}
                  onCancel={() => activeRun && !isDraft && snapshot && void runActions.cancelRun({ runId: activeRun.id, sessionId: snapshot.session.id })}
                  onModelChange={(id) => modelActions.selectModel(id)}
                  onReasoningSelectionChange={(selection) => {
                    if (modelState.selectedModelId) {
                      modelActions.setReasoningSelection(modelState.selectedModelId, selection);
                    }
                  }}
                  onOpenModelSettings={handleOpenModelSettings}
                  showSessionContext={showSessionSetup}
                  project={sessionProject ?? null}
                  projectless={currentSnapshot.session.projectless === true}
                  remoteConnection={currentSnapshot.session.remoteConnection}
                  draftRemote={remoteDraftId ? {
                    connections: remoteConnections,
                    selected: draftRemoteTarget,
                    onChange: (id) => {
                      const target = remoteConnections.find((entry) => entry.id === id);
                      setDraftRemoteSelection(target ? { draftId: remoteDraftId, target } : undefined);
                    },
                    onSettings: () => {
                      setSettingsCategory("remote_connections");
                      setSettingsOpen(true);
                      setDockOpen(false);
                      setDockExpanded(false);
                    },
                  } : undefined}
                  executionMode={currentSnapshot.session.executionMode}
                  branch={sessionBranch}
                  branches={sessionIsLocal ? gitReviewState.projectContext?.branches : undefined}
                  onBranchChange={sessionIsLocal ? (branch) => void switchLocalBranch(branch) : undefined}
                  branchChanging={sessionState.pending.branchSessionId === currentSnapshot.session.id}
                  draftGit={draftGit.view}
                  onSelectProject={() => void handleSelectProject()}
                  onLeaveProject={() => handleCreateSession()}
                  onExecutionModeChange={sessionHasGit ? requestExecutionModeChange : undefined}
                  onCompactContext={!isDraft && contextRun?.id ? () => {
                    void window.eidosRuntime.requestContextCompaction(contextRun.id).then(
                      () => showToast(t("已请求压缩当前上下文。"), "info", 2500),
                      () => showToast(t("当前无法压缩上下文，请稍后重试。"), "error", 3500),
                    );
                  } : undefined}
                  onForkSession={!isDraft && !sessionState.pending.creatingSession && latestForkableItem
                    ? () => handleFeedFork(latestForkableItem)
                    : undefined}
                  onOpenReview={!isDraft && contextRun?.id
                    ? () => handleOpenReview({ runId: contextRun.id })
                    : undefined}
                />
                </ComposerSlot>
                </SessionCanvas>
                </InputDropZone>
              </div>

            </div>
            </div>



            {dockOpen && !dockExpanded && (
              <div
                className="workspace-dock-resize-handle"
                role="separator"
                aria-label={t("调整工作区宽度")}
                aria-orientation="vertical"
                aria-valuemin={getDockResizeBounds().min}
                aria-valuemax={getDockResizeBounds().max}
                aria-valuenow={dockWidth ?? getCurrentDockWidth()}
                tabIndex={0}
                onPointerDown={handleDockResizePointerDown}
                onPointerMove={handleDockResizePointerMove}
                onPointerUp={finishDockResize}
                onPointerCancel={finishDockResize}
                onKeyDown={handleDockResizeKeyDown}
              />
            )}

            <div className="workspace-drawer" inert={!dockOpen} aria-hidden={!dockOpen}>
            {(dockOpen || dockRetained) && availableTools.length > 0 && (
              <WorkspaceDock
                actions={workspaceToggle}
                activeTabId={activeTabId}
                availableTools={availableTools}
                expanded={dockExpanded}
                openTabs={decoratedOpenTabs}
                sessionTitle={currentSnapshot.session.title}
                onAddTool={openTool}
                onCloseTab={closeTab}
                onSelectTab={setActiveTabId}
                onToggleExpanded={() => setDockExpanded((expanded) => !expanded)}
                renderTab={(tab) => {
                  if (tab.kind === "agent") return <AgentWorkspacePanel
                    key={`${currentSnapshot.session.id}:${tab.id}`}
                    agents={agents.state?.agents ?? []}
                    agentId={tab.id.startsWith("agent-") ? tab.id.slice(6) : undefined}
                    models={feedModels}
                    error={agents.error}
                    stopping={agents.stopping}
                    onOpen={openAgent}
                    onStop={(agent) => { void agents.stop(agent); }}
                    approvals={approvals}
                    respondingApprovalIds={respondingApprovalIds}
                    respondingKindByApprovalId={respondingKindByApprovalId}
                    expiredApprovalIds={approvalState.expiredApprovalIds}
                    errorsByApprovalId={errorsByApprovalId}
                    onApprove={(request) => void approvalActions.approve(request)}
                    onReject={(request, feedback) => void approvalActions.reject(request, feedback)}
                    onOpenFile={handleOpenFileInDock}
                    onOpenPlan={handleOpenPlan}
                    workspaceRoot={currentSnapshot.session.workspaceRoot}
                    onBackToList={openAgentList}
                    expanded={dockExpanded}
                  />;
                  if (tab.kind === "tasks") return <BackgroundTaskPanel
                    key={`${currentSnapshot.session.id}:tasks`}
                    list={backgroundTasks.list}
                    error={backgroundTasks.error}
                    taskId={backgroundTaskId}
                    latestRunId={currentSnapshot.runs.at(-1)?.id}
                    items={currentSnapshot.items}
                    stopping={backgroundTasks.stopping}
                    onOpen={(task) => setBackgroundTaskId(task.toolCallId)}
                    onBack={() => setBackgroundTaskId(undefined)}
                    onStop={(task) => { void backgroundTasks.stop(task); }}
                  />;
                  if (tab.kind === "team" && teams.team) return <TeamPanel
                    key={`${currentSnapshot.session.id}:team`}
                    team={teams.team}
                    usage={teams.usage}
                    actions={teams}
                    memberName={teamMember}
                    onOpenMember={setTeamMember}
                    onBack={() => setTeamMember(undefined)}
                    onCancelRun={(runId, sessionId) => void runActions.cancelRun({ runId, sessionId })}
                    approvals={approvals}
                    respondingApprovalIds={respondingApprovalIds}
                    respondingKindByApprovalId={respondingKindByApprovalId}
                    expiredApprovalIds={approvalState.expiredApprovalIds}
                    errorsByApprovalId={errorsByApprovalId}
                    onApprove={(request) => void approvalActions.approve(request)}
                    onReject={(request, feedback) => void approvalActions.reject(request, feedback)}
                    onOpenFile={handleOpenFileInDock}
                    workspaceRoot={currentSnapshot.session.workspaceRoot}
                    models={feedModels}
                  />;
                  if (tab.kind === "text-review" && reviewRequest) return <TextReviewPanel
                    key={`${executionKey}:${reviewRequest.requestId}`} sessionId={currentSnapshot.session.id}
                    runId={reviewRequest.runId} path={reviewRequest.path} items={completeSessionItems.items}
                    loading={completeSessionItems.loading} error={completeSessionItems.error}
                    onFeedback={handleReviewFeedback} disabled={Boolean(activeRun) || runState.isSubmitting}
                    onRefresh={() => currentSnapshot && void sessionActions.selectSession(currentSnapshot.session)}
                    expanded={dockExpanded} />;
                  if (tab.kind === "plan") {
                    return (
                      <PlanPanel
                        key={currentSnapshot.session.id}
                        sessionId={currentSnapshot.session.id}
                        plan={planning.state?.plans[0]}
                        historyPlans={planning.state?.plans && planning.state.plans.length > 1 ? planning.state.plans.slice(1) : []}
                        ready={isStorageReady && runtimeStatus.state === "ready"}
                        canEdit={!activeRun && !runState.isSubmitting && !worktreeRestoreRequired}
                        onExecute={(plan) => submitPlan(plan)}
                        onRevise={(plan, feedback) => submitPlan(plan, feedback)}
                        onSaved={planning.refresh}
                      />
                    );
                  }
                  if (tab.kind === "review") {
                    return sessionHasGitRepositories ? (
                      <GitChangesPanel
                        projectId={currentSnapshot.session.project?.id}
                      sourceWorkspace={isDraft && currentSnapshot.session.executionMode === "worktree"}
                      workspaceRevision={draftGitRevision}
                        roots={currentSnapshot.session.roots}
                        sessionId={currentSnapshot.session.id}
                        workspaceRoot={currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.roots?.[0]?.repositoryRoot ?? currentSnapshot.session.workspaceRoot}
                        items={completeSessionItems.items}
                        latestRunId={currentSnapshot.runs.filter((run) => !run.inherited).at(-1)?.id}
                        previousItemId={currentSnapshot.previousItemId}
                        lastTurnRequest={reviewRequest}
                        scope={gitReviewState.scope}
                        status={gitReviewState.status}
                        summary={gitReviewState.summary}
                        loading={gitReviewState.loadingStatus || gitReviewState.loadingSummary}
                        error={gitReviewState.error}
                        onScopeChange={gitReviewActions.selectScope}
                        onRefresh={gitReviewActions.refresh}
                        onSendReviewFeedback={handleReviewFeedback}
                        reviewFeedbackDisabled={Boolean(activeRun) || runState.isSubmitting}
                        workflowDisabled={
                          isDraft
                          || runState.isSubmitting
                          || handoffBusy
                          || sessionState.pending.branchSessionId === currentSnapshot.session.id
                          || sessionState.pending.creatingBranchSessionId === currentSnapshot.session.id
                        }
                        workspaceMutationDisabled={Boolean(activeRun)}
                        onCreateBranch={
                          !isDraft && (sessionIsLocal || (sessionWorktree?.state === "active" && sessionWorktree.branch === null))
                            ? () => openCreateBranch(currentSnapshot.session.id, sessionIsLocal ? "local" : "worktree")
                            : undefined
                        }
                        modelId={modelState.selectedModelId}
                        expanded={dockExpanded}
                      />
                    ) : null;
                  }
                  if (tab.kind === "terminal") {
                    const tabKey = `${currentSnapshot.session.id}:${tab.id}`;
                    return (
                      <Suspense fallback={<p className="terminal-panel__message" role="status">{t("正在准备终端…")}</p>}>
                        <TerminalPanel
                          key={tabKey}
                          tabKey={tabKey}
                          keepAlive
                          sessionId={currentSnapshot.session.id}
                          workspaceRoot={currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot}
                          {...(currentSnapshot.session.project?.id
                            ? { projectId: currentSnapshot.session.project.id }
                            : {})}
                          active={dockOpen && activeTabId === tab.id}
                        />
                      </Suspense>
                    );
                  }
                  if (tab.kind === "browser") return <BrowserPanel
                    key={executionKey} browserId={tab.id} sessionId={currentSnapshot.session.id} executionKey={executionKey}
                    workspaceRoot={currentSnapshot.session.roots?.[0]?.path ?? currentSnapshot.session.worktree?.worktreeRoot ?? currentSnapshot.session.workspaceRoot}
                    active={dockOpen && activeTabId === tab.id}
                    request={browserRequest?.browserId === tab.id ? { url: browserRequest.url, id: browserRequest.id } : undefined}
                    onPageStateChange={(pageState) => {
                      setOpenTabs((currentTabs) => currentTabs.map((t) => {
                        if (t.id !== tab.id) return t;
                        const title = pageState.title?.trim() || (pageState.url ? getBrowserTabTitle(pageState.url) : t.title);
                        if (t.title === title && t.loading === pageState.loading) return t;
                        return {
                          ...t,
                          ...(title ? { title } : {}),
                          loading: pageState.loading,
                        };
                      }));
                    }}
                  />;
                  return (
                  <WorkspaceExplorer
                      roots={currentSnapshot.session.roots}
                      sessionId={currentSnapshot.session.id}
                      executionKey={executionKey}
                      layout={dockExpanded ? "expanded" : "side"}
                      openRequest={explorerOpenRequest}
                      externalTabs
                      activeFilePath={tab.filePath}
                      activeFileRootId={tab.rootId}
                      onOpenFileTab={openFileTabInDock}
                      gitFileStats={sessionHasGitRepositories ? (gitReviewState.summary?.fileStats ?? []) : undefined}
                      readFileDiff={sessionHasGitRepositories ? readExplorerFileDiff : undefined}
                      {...(isDraft && currentSnapshot.session.workspaceRoot ? {
                        listDirectory: (sid: string, path: string, selectedRoot?: string) =>
                          window.eidosRuntime.listWorkspaceDirectory(
                            sid,
                            path,
                            undefined,
                            selectedRoot ?? currentSnapshot.session.workspaceRoot,
                            currentSnapshot.session.project?.id,
                          ),
                        readPreview: (sid: string, path: string, selectedRoot?: string) =>
                          window.eidosRuntime.readWorkspaceFilePreview(
                            sid,
                            path,
                            selectedRoot ?? currentSnapshot.session.workspaceRoot,
                            currentSnapshot.session.project?.id,
                          ),
                      } : {})}
                    />
                  );
                }}
              />
            )}
            </div>
            </div>
          </>
        ) : (
          <>
            <header className="workspace-header workspace-header--empty" aria-hidden="true" />
            <WelcomeMessage />
        </>
      )}
      </section>

      {!sidebarOpen && !settingsOpen && !automationsOpen && (
        <div className="collapsed-navigation-bar">
          <NavigationControls
            sidebarOpen={sidebarOpen}
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            onToggleSidebar={toggleSidebar}
            onGoBack={handleGoBack}
            onGoForward={handleGoForward}
            showTrafficSpacer={true}
          />
        </div>
      )}

      <ProjectPicker
        open={projectPickerOpen}
        projects={sessionState.projects}
        selectedProjectId={currentSnapshot?.session.project?.id}
        anchorRef={composerRef}
        getFallbackFocus={getDialogFallbackFocus}
        onSelect={handleSelectProjectFromPicker}
        onCreate={handleOpenCreateProject}
        onClose={() => setProjectPickerOpen(false)}
      />
      {currentSnapshot && !isDraft && sessionHasGit && gitReviewState.status && (
        <GitWorkflowControls
          sessionId={currentSnapshot.session.id}
          workspaceRoot={currentSnapshot.session.project?.workspaceRoot ?? currentSnapshot.session.workspaceRoot}
          status={gitReviewState.status}
          disabled={
            Boolean(activeRun)
            || runState.isSubmitting
            || handoffBusy
            || sessionState.pending.branchSessionId === currentSnapshot.session.id
            || sessionState.pending.creatingBranchSessionId === currentSnapshot.session.id
          }
          onRefresh={gitReviewActions.refresh}
          diffSummary={gitReviewState.summary?.scope === "head" ? gitReviewState.summary : undefined}
          openRequest={workflowOpenRequest}
          onClose={() => setWorkflowOpenRequest(0)}
          modelId={modelState.selectedModelId}
          dialogOnly
          onCreateBranch={
            sessionIsLocal || (sessionWorktree?.state === "active" && sessionWorktree.branch === null)
              ? () => openCreateBranch(currentSnapshot.session.id, sessionIsLocal ? "local" : "worktree")
              : undefined
          }
        />
      )}
      <ProjectEditorDialog
        open={Boolean(projectToEdit)} project={projectToEdit} busy={projectEditBusy} error={projectEditError}
        getFallbackFocus={getDialogFallbackFocus}
        onSave={(name, roots, primary) => void handleSaveProject(name, roots, primary)}
        onCancel={() => { if (projectEditBusy) return; projectEditorGeneration.current++; setProjectToEdit(undefined); }}
        canRemove={!sessionState.sessions.some((session) => session.project?.id === projectToEdit?.id)}
        onRemove={() => { if (projectToEdit) { setProjectToEdit(undefined); requestDeleteProject(projectToEdit); } }}
      />
      <CreateProjectDialog
        open={createProjectOpen}
        sourceFolder={createProjectFolder}
        busy={createProjectBusy}
        error={createProjectError}
        getFallbackFocus={getDialogFallbackFocus}
        onCreate={(name, folder) => void handleCreateProject(name, folder)}
        onCreateFolders={(name, roots, primary) => void handleCreateProjectFolders(name, roots, primary)}
        onSelectFolder={() => void handleSelectProjectFolder()}
        onCancel={() => {
          if (createProjectBusy) return;
          setCreateProjectOpen(false);
          setCreateProjectError(undefined);
        }}
      />
      <CreateBranchDialog
        open={Boolean(createBranchSessionId)}
        mode={createBranchMode}
        busy={sessionState.pending.creatingBranchSessionId !== undefined}
        error={sessionState.error}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={(branch) => void confirmCreateBranch(branch)}
        onCancel={() => {
          setCreateBranchSessionId(undefined);
          setCreateBranchMode("worktree");
          sessionActions.setError(undefined);
        }}
      />
      <HandoffDialog
        open={Boolean(handoffSessionId)}
        currentMode={currentSnapshot?.session.executionMode ?? "local"}
        currentBranch={sessionBranch}
        branches={gitReviewState.projectContext?.branches ?? []}
        associatedWorktreeId={currentSnapshot?.session.associatedWorktreeId}
        changedFileCount={gitReviewState.projectContext?.changedFileCount ?? 0}
        busy={handoffBusy}
        error={sessionState.error}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={(target, branch) => void confirmHandoff(target, branch)}
        onCancel={() => {
          if (handoffBusy) return;
          setHandoffSessionId(undefined);
          sessionActions.setError(undefined);
        }}
      />
      <ForkConversationDialog
        open={forkSelection !== null}
        session={forkSelection?.session}
        forkTarget={forkTarget}
        busy={sessionState.pending.creatingSession === true}
        error={sessionState.error}
        onTargetChange={setForkTarget}
        onCancel={() => setForkSelection(null)}
        onConfirm={() => { if (forkSelection) void createConversationFork(forkSelection.session, forkSelection.item, forkTarget); }}
      />
      <ConfirmDialog
        open={Boolean(checkpointToRewind)}
        title={t("回退工作区到此轮之前？")}
        description={checkpointToRewind
          ? t("将恢复工作区文件到检查点（HEAD {{gitHead}}）状态，该轮之后的工作区修改将被覆盖。", { gitHead: checkpointToRewind.gitHead ? checkpointToRewind.gitHead.slice(0, 7) : t("快照") })
          : ""}
        confirmLabel={t("回退工作区")}
        cancelLabel={t("取消")}
        isDestructive
        busy={rewindBusy}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={() => void confirmCheckpointRewind()}
        onCancel={() => { if (!rewindBusy) { setCheckpointToRewind(undefined); } }}
      />
      <ConfirmDialog
        open={Boolean(draftGit.requestedSwitch)}
        title={t("切换到 {{branch}}？", { branch: draftGit.requestedSwitch?.branch ?? "" })}
        description={<p>{withElements(t("此操作会切换 <repo/> 的本地分支。其他使用此目录的会话也会看到新分支。"), {
          repo: <strong>{draftGit.requestedSwitch?.observed.repositoryRoot ?? sessionProject?.workspaceRoot}</strong>,
        })}</p>}
        confirmLabel={t("切换本地分支")}
        initialFocus="cancel"
        className="draft-git-switch-dialog"
        busy={draftGit.switchBusy}
        error={draftGit.switchError}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={() => void confirmDraftGitSwitch()}
        onCancel={draftGit.cancelSwitch}
      />
      <ConfirmDialog
        open={Boolean(sessionToDelete)}
        title={t("删除任务\"{{title}}\"？", { title: sessionToDelete?.title ?? t("新会话") })}
        description={t("项目文件不会被删除。删除后无法撤销。")}
        confirmLabel={t("删除")}
        cancelLabel={t("取消")}
        isDestructive
        busy={deleteBusy}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={() => void confirmDelete()}
        onCancel={() => { setSessionToDelete(undefined); }}
      />
      <ConfirmDialog
        open={Boolean(projectToDelete)}
        title={t("删除项目\"{{name}}\"？", { name: projectToDelete?.name ?? (projectToDelete?.workspaceRoot ? pathBasename(projectToDelete.workspaceRoot) : undefined) ?? t("项目") })}
        description={t("只会删除 Eidos 中的项目记录，不会删除项目文件或 Git 仓库。")}
        confirmLabel={t("删除")}
        cancelLabel={t("取消")}
        isDestructive
        busy={projectDeleteBusy}
        getFallbackFocus={getDialogFallbackFocus}
        onConfirm={() => void confirmDeleteProject()}
        onCancel={() => { setProjectToDelete(undefined); }}
      />
    </main>
    </InputContextProvider>
    </ArtifactProvider>
    </McpPluginNamesContext.Provider>
    </GitCommitJobsContext.Provider>
  );
}
