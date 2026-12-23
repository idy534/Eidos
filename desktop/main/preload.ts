import type { QoderConnectionRequest, QoderConnectionState } from "../shared/qoder.js";
import type { ProjectUpdateRequest, ProjectCreateFoldersRequest, GitWorkspaceRequest } from "../shared/project-workspaces.js";
import type { ShellEnvironmentReadRequest, ShellEnvironmentRefreshRequest, ShellEnvironmentSaveRequest, ShellEnvironmentResponse } from "../shared/shell-environment.js";
import type { GuardrailsReadRequest, GuardrailsSaveRequest, GuardrailsResponse } from "../shared/guardrails.js";
import type { PersonalizationReadRequest, PersonalizationSaveRequest, PersonalizationResponse } from "../shared/personalization.js";
import type { WebAccessSaveRequest, WebAccessSettings, WebSearchReadRequest, WebSearchSaveRequest, WebSearchResponse, WebSearchOfficialPageRequest } from "../shared/web-search.js";
import type { CustomProviderRequest, CustomProviderResult } from "../shared/custom-models.js";
import type { ChannelResponse, ChannelSaveRequest, ChannelReadRequest } from "../shared/channels.js";
import type { MemoryMethods } from "../shared/memory.js";
import type { PersonalMethods } from "../shared/personal.js";
import type { TeamMethods } from "../shared/teams.js";
import type { AgentCatalogResponse, AgentChanges, AgentChangesRequest, AgentMessageFromUserRequest, CollaborationState } from "../shared/collaboration.generated.js";
import type { AgentDefinitionSaveRequest, AgentDefinitionRemoveRequest } from "../shared/collaboration.generated.js";
import type { RunPlanningOptions, PlanningReadResponse, AnswerInputRequest, UserInputRequest, PlanDocument, PlanEditRequest } from "../shared/planning.generated.js";
import type { InputDraft, InputPrepareRequest } from "../shared/input-context.js";
import type { AppUpdateState } from "../shared/app-update.js";
import type { Language } from "../shared/i18n/language.js";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { IPC } from "../shared/index.js";
import type { EidosRuntimeAPI, Unsubscribe } from "../shared/ipc-api.js";
import type { SidebarPinsResponse, SidebarSetPinnedRequest } from "../shared/sidebar.js";
import type { QueuedRunChangeResponse, QueuedRunDeleteRequest, QueuedRunSteerRequest, QueuedRunUpdateRequest, QueuedRunListRequest, QueuedRunListResponse } from "../shared/queued-runs.js";
import type {
  RuntimeStatus,
  RuntimeHealth,
  SessionListResult,
  SessionSnapshot,
  ToolTextPage,
  EventListResult,
  Session,
  SessionHandoffResult,
  SessionRestoreWorktreeResult,
  Project,
  ProjectListResult,
  DeleteProjectResult,
  WorktreeSettings,
  ProjectGitContext,
  CreateBranchResult,
  DeleteSessionResult,
  GitDiffScope,
  SessionGitDiff,
  SessionGitStatus,
  SessionGitMutationResult,
  SessionGitCommitResult,
  SessionGitSuggestCommitMessageResult,
  SessionCheckpoint,
  CheckpointRewindResult,
  ReviewComment,
  ReviewCommentCreateInput,
  GitRemoteStatus,
  GitFetchResult,
  GitPullResult,
  GitPushResult,
  GitMergeResult,
  GitRebaseResult,
  Run,
  ContextUsage,
  ModelId,
  ModelReasoningSelection,
  ApprovalMode,
  ModelListResult,
  ModelOption,
  ModelPresetsResult,
  ModelCreateInput,
  ModelUpdateInput,
  ApprovalRequest,
  PluginListResult,
  PluginRecord,
  SkillListResult,
  SkillListScope,
  SkillMetadata,
  SkillDetail,
  SkillRemoval,
  McpListResult,
  McpServerRecord,
  McpCreateInput,
  McpUpdateInput,
  McpServerRemoval,
  ExtensionSnapshot,
  RuntimeNotification,
  AppShortcut,
  WorkspaceDirectoryListing,
  WorkspaceFileSearchResult,
  WorkspaceFilePreview,
  TerminalSessionInfo,
  TerminalDataEvent,
  TerminalExitEvent,
} from "../shared/domain-contracts.js";
import type {
  ItemFeedbackResult,
  ResponseActionState,
  ResponseFeedbackValue,
  RunRevisionResult,
} from "../shared/response-actions.js";

const api: EidosRuntimeAPI = {
  goal: (request) => ipcRenderer.invoke(IPC.GOAL_EXECUTE, request),
  personal: <K extends keyof PersonalMethods>(method: K, request: PersonalMethods[K]["request"]): Promise<PersonalMethods[K]["response"]> => ipcRenderer.invoke(IPC.PERSONAL_REQUEST, method, request),
  team: <K extends keyof TeamMethods>(method: K, request: TeamMethods[K]["request"]): Promise<TeamMethods[K]["response"]> => ipcRenderer.invoke(IPC.TEAM_REQUEST, method, request),
  readWorkspaceFileForFind: (request) => ipcRenderer.invoke(IPC.WORKSPACE_READ_FOR_FIND, request),
  searchSessions: (request) => ipcRenderer.invoke(IPC.SEARCH_SESSIONS, request),
  readSessionAround: (request) => ipcRenderer.invoke(IPC.SESSION_READ_AROUND, request),
  // Runtime status
  getStatus: (): Promise<RuntimeStatus> => ipcRenderer.invoke(IPC.RUNTIME_GET_STATUS),
  getHealth: (): Promise<RuntimeHealth> => ipcRenderer.invoke(IPC.RUNTIME_HEALTH),
  restartRuntime: (): Promise<RuntimeStatus> => ipcRenderer.invoke(IPC.RUNTIME_RESTART),
  readKeepAwake: () => ipcRenderer.invoke(IPC.KEEP_AWAKE_READ),
  saveKeepAwake: (settings) => ipcRenderer.invoke(IPC.KEEP_AWAKE_SAVE, settings),
  initialLanguage: process.argv.includes("--eidos-language=en") ? "en" : "zh-CN",
  readLanguageSettings: () => ipcRenderer.invoke(IPC.LANGUAGE_READ),
  saveLanguagePreference: (preference) => ipcRenderer.invoke(IPC.LANGUAGE_SAVE, preference),
  onLanguageChange: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, language: Language) => callback(language);
    ipcRenderer.on(IPC.LANGUAGE_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.LANGUAGE_CHANGED, listener); };
  },
  getAppUpdateState: () => ipcRenderer.invoke(IPC.APP_UPDATE_GET_STATE),
  checkAppUpdate: () => ipcRenderer.invoke(IPC.APP_UPDATE_CHECK),
  downloadAppUpdate: () => ipcRenderer.invoke(IPC.APP_UPDATE_DOWNLOAD),
  cancelAppUpdate: () => ipcRenderer.invoke(IPC.APP_UPDATE_CANCEL),
  installAppUpdate: () => ipcRenderer.invoke(IPC.APP_UPDATE_INSTALL),
  openAppUpdateRelease: () => ipcRenderer.invoke(IPC.APP_UPDATE_OPEN_RELEASE),
  onAppUpdateState: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: AppUpdateState) => callback(state);
    ipcRenderer.on(IPC.APP_UPDATE_STATE_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.APP_UPDATE_STATE_EVENT, listener);
  },
  setThemeSource: (source) => ipcRenderer.invoke(IPC.THEME_SET_SOURCE, source),
  exportDiagnostics: (): Promise<boolean> => ipcRenderer.invoke(IPC.DIAGNOSTICS_EXPORT),
  onStatus: (callback: (status: RuntimeStatus) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, status: RuntimeStatus) => callback(status);
    ipcRenderer.on(IPC.RUNTIME_STATUS_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.RUNTIME_STATUS_EVENT, listener);
  },

  // Workspace
  selectWorkspace: (): Promise<string | null> => ipcRenderer.invoke(IPC.WORKSPACE_SELECT),
  listWorkspaceDirectory: (
    sessionId: string,
    path: string,
    limit?: number,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceDirectoryListing> =>
    ipcRenderer.invoke(IPC.WORKSPACE_LIST_DIRECTORY, sessionId, path, limit, workspaceRoot, projectId),
  findWorkspaceFiles: (
    sessionId: string,
    query: string,
    limit?: number,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFileSearchResult> =>
    ipcRenderer.invoke(IPC.WORKSPACE_FIND_FILES, sessionId, query, limit, workspaceRoot, projectId),
  prepareWorkspacePreview: (
    sessionId: string,
    path: string,
    version?: string,
    workspaceRoot?: string,
    projectId?: string,
  ) => ipcRenderer.invoke(IPC.WORKSPACE_PREVIEW_URL, sessionId, path, version, workspaceRoot, projectId),
  releaseWorkspacePreview: (url: string) => ipcRenderer.invoke(IPC.WORKSPACE_RELEASE_PREVIEW, url),
  openBrowser: (
    sessionId: string,
    browserId: string,
    url: string,
    workspaceRoot?: string,
  ) => ipcRenderer.invoke(IPC.BROWSER_OPEN, sessionId, browserId, url, workspaceRoot),
  setBrowserBounds: (sessionId: string, browserId: string, bounds: import("../shared/domain-contracts.js").BrowserBounds | null) => ipcRenderer.invoke(IPC.BROWSER_BOUNDS, sessionId, browserId, bounds),
  closeBrowser: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_CLOSE, sessionId, browserId),
  stopBrowser: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_STOP, sessionId, browserId),
  readBrowserState: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_STATE, sessionId, browserId),
  browserGoBack: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_GO_BACK, sessionId, browserId),
  browserGoForward: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_GO_FORWARD, sessionId, browserId),
  onBrowserState: (callback: (event: import("../shared/domain-contracts.js").BrowserStateEvent) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, browserEvent: import("../shared/domain-contracts.js").BrowserStateEvent) =>
      callback(browserEvent);
    ipcRenderer.on(IPC.BROWSER_STATE_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.BROWSER_STATE_EVENT, listener);
  },
  annotateBrowser: (sessionId: string, browserId: string) => ipcRenderer.invoke(IPC.BROWSER_ANNOTATE, sessionId, browserId),
  readWorkspaceFilePreview: (
    sessionId: string,
    path: string,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFilePreview> =>
    ipcRenderer.invoke(IPC.WORKSPACE_READ_FILE_PREVIEW, sessionId, path, workspaceRoot, projectId),
  openWorkspacePathInEditor: (sessionId: string, path: string, rootId?: string): Promise<void> =>
    ipcRenderer.invoke(IPC.WORKSPACE_OPEN_IN_EDITOR, sessionId, path, rootId),
  showItemInFolder: (path: string): Promise<void> =>
    ipcRenderer.invoke(IPC.WORKSPACE_SHOW_IN_FINDER, path),
  openPath: (path: string): Promise<void> =>
    ipcRenderer.invoke(IPC.WORKSPACE_OPEN_PATH, path),

  // User terminal
  createTerminal: (
    sessionId: string,
    workspaceRoot?: string,
    projectId?: string,
    preferredShell?: string,
  ): Promise<TerminalSessionInfo> =>
    ipcRenderer.invoke(IPC.TERMINAL_CREATE, sessionId, workspaceRoot, projectId, preferredShell),
  writeTerminal: (terminalId: string, data: string): Promise<void> =>
    ipcRenderer.invoke(IPC.TERMINAL_WRITE, terminalId, data),
  resizeTerminal: (terminalId: string, columns: number, rows: number): Promise<void> =>
    ipcRenderer.invoke(IPC.TERMINAL_RESIZE, terminalId, columns, rows),
  closeTerminal: (terminalId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.TERMINAL_CLOSE, terminalId),
  onTerminalData: (callback: (event: TerminalDataEvent) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, terminalEvent: TerminalDataEvent) =>
      callback(terminalEvent);
    ipcRenderer.on(IPC.TERMINAL_DATA_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.TERMINAL_DATA_EVENT, listener);
  },
  onTerminalExit: (callback: (event: TerminalExitEvent) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, terminalEvent: TerminalExitEvent) =>
      callback(terminalEvent);
    ipcRenderer.on(IPC.TERMINAL_EXIT_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.TERMINAL_EXIT_EVENT, listener);
  },

  listRemoteConnections: () => ipcRenderer.invoke(IPC.REMOTE_CONNECTIONS_LIST),
  addRemoteConnection: (request) => ipcRenderer.invoke(IPC.REMOTE_CONNECTION_ADD, request),
  removeRemoteConnection: (request) => ipcRenderer.invoke(IPC.REMOTE_CONNECTION_REMOVE, request),
  testRemoteConnection: (request) => ipcRenderer.invoke(IPC.REMOTE_CONNECTION_TEST, request),
  readShellEnvironment: (request: ShellEnvironmentReadRequest = {}): Promise<ShellEnvironmentResponse> => ipcRenderer.invoke(IPC.SHELL_ENVIRONMENT_READ, request),
  readGuardrails: (request: GuardrailsReadRequest = {}): Promise<GuardrailsResponse> => ipcRenderer.invoke(IPC.GUARDRAILS_READ, request),
  saveGuardrails: (request: GuardrailsSaveRequest): Promise<GuardrailsResponse> => ipcRenderer.invoke(IPC.GUARDRAILS_SAVE, request),
  readPersonalization: (request: PersonalizationReadRequest = {}): Promise<PersonalizationResponse> => ipcRenderer.invoke(IPC.PERSONALIZATION_READ, request),
  savePersonalization: (request: PersonalizationSaveRequest): Promise<PersonalizationResponse> => ipcRenderer.invoke(IPC.PERSONALIZATION_SAVE, request),
  saveShellEnvironment: (request: ShellEnvironmentSaveRequest): Promise<ShellEnvironmentResponse> => ipcRenderer.invoke(IPC.SHELL_ENVIRONMENT_SAVE, request),
  refreshShellEnvironment: (request: ShellEnvironmentRefreshRequest = {}): Promise<ShellEnvironmentResponse> => ipcRenderer.invoke(IPC.SHELL_ENVIRONMENT_REFRESH, request),
  readWebAccess: (): Promise<WebAccessSettings> => ipcRenderer.invoke(IPC.WEB_ACCESS_READ),
  saveWebAccess: (request: WebAccessSaveRequest): Promise<WebAccessSettings> => ipcRenderer.invoke(IPC.WEB_ACCESS_SAVE, request),
  readWebSearch: (request: WebSearchReadRequest = {}): Promise<WebSearchResponse> => ipcRenderer.invoke(IPC.WEB_SEARCH_READ, request),
  saveWebSearch: (request: WebSearchSaveRequest): Promise<WebSearchResponse> => ipcRenderer.invoke(IPC.WEB_SEARCH_SAVE, request),
  openWebSearchOfficialPage: (request: WebSearchOfficialPageRequest): Promise<void> => ipcRenderer.invoke(IPC.WEB_SEARCH_OFFICIAL_PAGE, request),
  readChannel: (request: ChannelReadRequest = {}): Promise<ChannelResponse> => ipcRenderer.invoke(IPC.CHANNEL_READ, request),
  saveChannel: (request: ChannelSaveRequest): Promise<ChannelResponse> => ipcRenderer.invoke(IPC.CHANNEL_SAVE, request),
  automation: (request: AutomationExecuteRequest): Promise<AutomationResponse> => ipcRenderer.invoke(IPC.AUTOMATION_EXECUTE, request),
  automationHistory: (request: AutomationHistoryRequest): Promise<AutomationResponse> => ipcRenderer.invoke(IPC.AUTOMATION_HISTORY, request),
  automationRunNow: (request: AutomationRunNowRequest): Promise<AutomationResponse> => ipcRenderer.invoke(IPC.AUTOMATION_RUN_NOW, request),

  // Sessions
  listSidebarPins: (): Promise<SidebarPinsResponse> => ipcRenderer.invoke(IPC.SIDEBAR_LIST_PINS),
  updateQueuedRun: (request: QueuedRunUpdateRequest): Promise<QueuedRunChangeResponse> =>
    ipcRenderer.invoke(IPC.RUN_UPDATE_QUEUED, request),
  listQueuedRuns: (request: QueuedRunListRequest): Promise<QueuedRunListResponse> =>
    ipcRenderer.invoke(IPC.RUN_LIST_QUEUED, request),
  steerQueuedRun: (request: QueuedRunSteerRequest): Promise<QueuedRunChangeResponse> =>
    ipcRenderer.invoke(IPC.RUN_STEER_QUEUED, request),
  deleteQueuedRun: (request: QueuedRunDeleteRequest): Promise<QueuedRunChangeResponse> =>
    ipcRenderer.invoke(IPC.RUN_DELETE_QUEUED, request),
  setSidebarPinned: (request: SidebarSetPinnedRequest): Promise<SidebarPinsResponse> =>
    ipcRenderer.invoke(IPC.SIDEBAR_SET_PINNED, request),
  createProject: (name: string | undefined, workspaceRoot: string): Promise<Project> =>
    ipcRenderer.invoke(IPC.PROJECT_CREATE, name, workspaceRoot),
  listProjects: (): Promise<ProjectListResult> => ipcRenderer.invoke(IPC.PROJECT_LIST),
  createProjectFolders: (request: ProjectCreateFoldersRequest): Promise<Project> => ipcRenderer.invoke(IPC.PROJECT_CREATE_FOLDERS, request),
  repositoryGit: (request: GitWorkspaceRequest) => ipcRenderer.invoke(IPC.GIT_REPOSITORY_REQUEST, request),
  readProject: (projectId: string): Promise<Project> => ipcRenderer.invoke(IPC.PROJECT_READ, { projectId }),
  updateProject: (request: ProjectUpdateRequest): Promise<Project> => ipcRenderer.invoke(IPC.PROJECT_UPDATE, request),
  deleteProject: (projectId: string): Promise<DeleteProjectResult> =>
    ipcRenderer.invoke(IPC.PROJECT_DELETE, projectId),
  listSessions: (cursor?: string): Promise<SessionListResult> => ipcRenderer.invoke(IPC.SESSION_LIST, cursor),
  readSession: (sessionId: string, options?: { itemLimit?: number; beforeItemId?: string }): Promise<SessionSnapshot> => ipcRenderer.invoke(IPC.SESSION_READ, sessionId, options),
  readToolText: (sessionId: string, toolCallId: string, field: "diff" | "result" | "content", sha256: string, offset = 0): Promise<ToolTextPage> => ipcRenderer.invoke(IPC.TOOL_TEXT_READ, sessionId, toolCallId, field, sha256, offset),
  listEvents: (sessionId: string, afterEventId: number): Promise<EventListResult> =>
    ipcRenderer.invoke(IPC.EVENT_LIST, sessionId, afterEventId),
  createSession: (
    workspaceRoot: string | null,
    options?: {
      projectId?: string; workspaceNameHint?: string; remoteConnectionId?: string;
      executionMode?: "local" | "worktree";
      baseRef?: string;
      includeLocalChanges?: boolean;
    },
  ): Promise<Session> => ipcRenderer.invoke(IPC.SESSION_CREATE, workspaceRoot, options),
  forkSession: (request) => ipcRenderer.invoke(IPC.SESSION_FORK, request),
  createSessionBranch: (sessionId: string, branch: string): Promise<CreateBranchResult> =>
    ipcRenderer.invoke(IPC.SESSION_CREATE_BRANCH, sessionId, branch),
  handoffSession: (
    sessionId: string,
    target: "local" | "worktree",
  ): Promise<SessionHandoffResult> => ipcRenderer.invoke(IPC.SESSION_HANDOFF, sessionId, target),
  restoreSessionWorktree: (sessionId: string): Promise<SessionRestoreWorktreeResult> =>
    ipcRenderer.invoke(IPC.SESSION_RESTORE_WORKTREE, sessionId),
  readWorktreeSettings: (): Promise<WorktreeSettings> =>
    ipcRenderer.invoke(IPC.WORKTREE_SETTINGS_READ),
  updateWorktreeSettings: (input: {
    automaticCleanup: boolean;
    managedWorktreeLimit: number;
  }): Promise<WorktreeSettings> => ipcRenderer.invoke(IPC.WORKTREE_SETTINGS_UPDATE, input),
  readProjectGitContext: (target: Parameters<EidosRuntimeAPI["readProjectGitContext"]>[0]): Promise<ProjectGitContext> =>
    ipcRenderer.invoke(IPC.PROJECT_GIT_CONTEXT, target),
  renameSession: (sessionId: string, title: string): Promise<Session> =>
    ipcRenderer.invoke(IPC.SESSION_RENAME, sessionId, title),
  deleteSession: (sessionId: string): Promise<DeleteSessionResult> =>
    ipcRenderer.invoke(IPC.SESSION_DELETE, sessionId),
  readSessionGitStatus: (sessionId: string): Promise<SessionGitStatus> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_STATUS, sessionId),
  readSessionGitDiff: (
    sessionId: string,
    scope: GitDiffScope,
    path?: string,
    compareRef?: string,
  ): Promise<SessionGitDiff> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_DIFF, sessionId, scope, path, compareRef),
  switchSessionGitBranch: (
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_SWITCH_BRANCH, sessionId, branch, operationId),
  createSessionGitBranch: (
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_CREATE_BRANCH, sessionId, branch, operationId),
  stageSessionGit: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_STAGE, sessionId, paths, operationId),
  unstageSessionGit: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_UNSTAGE, sessionId, paths, operationId),
  discardSessionGit: (
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_DISCARD, sessionId, paths, operationId),
  stageSessionGitHunk: (
    sessionId: string,
    patch: string,
    reverse: boolean,
    operationId: string,
  ): Promise<SessionGitMutationResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_STAGE_HUNK, sessionId, patch, reverse, operationId),
  suggestSessionGitCommitMessage: (
    sessionId: string,
    includeUnstaged = true,
    modelId?: string,
  ): Promise<SessionGitSuggestCommitMessageResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_SUGGEST_COMMIT_MESSAGE, sessionId, includeUnstaged, modelId),
  commitSessionGit: (
    sessionId: string,
    message: string,
    operationId: string,
  ): Promise<SessionGitCommitResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_COMMIT, sessionId, message, operationId),
  listCheckpoints: (sessionId: string): Promise<SessionCheckpoint[]> =>
    ipcRenderer.invoke(IPC.CHECKPOINT_LIST, sessionId),
  rewindCheckpoint: (
    sessionId: string,
    checkpointId: string,
    operationId?: string,
  ): Promise<CheckpointRewindResult> =>
    ipcRenderer.invoke(IPC.CHECKPOINT_REWIND, sessionId, checkpointId, operationId),
  listReviewComments: (
    sessionId: string,
    path?: string,
    scope?: GitDiffScope,
  ): Promise<ReviewComment[]> =>
    ipcRenderer.invoke(IPC.REVIEW_LIST_COMMENTS, sessionId, path, scope),
  createReviewComment: (
    sessionId: string,
    input: ReviewCommentCreateInput,
    operationId: string,
  ): Promise<ReviewComment> =>
    ipcRenderer.invoke(IPC.REVIEW_CREATE_COMMENT, sessionId, input, operationId),
  deleteReviewComment: (
    sessionId: string,
    commentId: string,
    operationId: string,
  ): Promise<string> =>
    ipcRenderer.invoke(IPC.REVIEW_DELETE_COMMENT, sessionId, commentId, operationId),
  readSessionGitRemoteStatus: (sessionId: string): Promise<GitRemoteStatus> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_REMOTE_STATUS, sessionId),
  fetchSessionGit: (
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitFetchResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_FETCH, sessionId, operationId, remote),
  pullSessionGit: (
    sessionId: string,
    operationId: string,
  ): Promise<GitPullResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_PULL, sessionId, operationId),
  pushSessionGit: (
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitPushResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_PUSH, sessionId, operationId, remote),
  mergeSessionGit: (
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitMergeResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_MERGE, sessionId, target, operationId),
  abortSessionGitMerge: (
    sessionId: string,
    operationId: string,
  ): Promise<GitMergeResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_MERGE_ABORT, sessionId, operationId),
  rebaseSessionGit: (
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitRebaseResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_REBASE, sessionId, target, operationId),
  continueSessionGitRebase: (
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_REBASE_CONTINUE, sessionId, operationId),
  abortSessionGitRebase: (
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult> =>
    ipcRenderer.invoke(IPC.SESSION_GIT_REBASE_ABORT, sessionId, operationId),

  // Runs
  onInputQuote: (callback: (text: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, text: string) => callback(text);
    ipcRenderer.on(IPC.INPUT_QUOTE, listener);
    return () => ipcRenderer.removeListener(IPC.INPUT_QUOTE, listener);
  },
  pickInputPaths: (directory = false) => ipcRenderer.invoke(IPC.INPUT_PICK, directory),
  inputPathForFile: (file: File) => webUtils.getPathForFile(file),
  prepareInput: (request: InputPrepareRequest) => ipcRenderer.invoke(IPC.INPUT_PREPARE, request),
  readInput: (id: string) => ipcRenderer.invoke(IPC.INPUT_READ, id),
  prepareInputPreview: (id: string) => ipcRenderer.invoke(IPC.INPUT_PREVIEW_URL, id),
  prepareToolContentPreview: (sessionId: string, toolCallId: string, index: number) =>
    ipcRenderer.invoke(IPC.TOOL_CONTENT_PREVIEW_URL, sessionId, toolCallId, index),
  releaseInputPreview: (url: string) => ipcRenderer.invoke(IPC.WORKSPACE_RELEASE_PREVIEW, url),
  pasteInputImage: (source?: string) => ipcRenderer.invoke(IPC.INPUT_PASTE_IMAGE, source),
  readInputDraft: (key: string) => ipcRenderer.invoke(IPC.INPUT_DRAFT_READ, key),
  writeInputDraft: (key: string, draft: InputDraft) => ipcRenderer.invoke(IPC.INPUT_DRAFT_WRITE, key, draft),
  listAgentTypes: (): Promise<AgentCatalogResponse> => ipcRenderer.invoke(IPC.AGENT_CATALOG),
  readAgentDefinition: (source: string) => ipcRenderer.invoke(IPC.AGENT_DEFINITION_READ, source),
  saveAgentDefinition: (request: AgentDefinitionSaveRequest) => ipcRenderer.invoke(IPC.AGENT_DEFINITION_SAVE, request),
  removeAgentDefinition: (request: AgentDefinitionRemoveRequest) => ipcRenderer.invoke(IPC.AGENT_DEFINITION_REMOVE, request),
  readAgents: (sessionId: string): Promise<CollaborationState> => ipcRenderer.invoke(IPC.AGENT_READ, sessionId),
  stopAgent: (parentRunId: string, agentId: string): Promise<CollaborationState> => ipcRenderer.invoke(IPC.AGENT_STOP, parentRunId, agentId),
  readBackgroundTasks: (sessionId: string, cursor?: string) => ipcRenderer.invoke(IPC.BACKGROUND_TASK_LIST, sessionId, cursor),
  stopBackgroundTask: (runId: string, toolCallId: string) => ipcRenderer.invoke(IPC.BACKGROUND_TASK_STOP, runId, toolCallId),
  moveShellToBackground: (runId: string, toolCallId: string) => ipcRenderer.invoke(IPC.BACKGROUND_TASK_PROMOTE, runId, toolCallId),
  messageAgent: (request: AgentMessageFromUserRequest): Promise<CollaborationState> => ipcRenderer.invoke(IPC.AGENT_MESSAGE, request),
  readAgentChanges: (request: AgentChangesRequest): Promise<AgentChanges> => ipcRenderer.invoke(IPC.AGENT_CHANGES, request),
  discardAgentWorkspace: (parentRunId: string, agentId: string): Promise<CollaborationState> => ipcRenderer.invoke(IPC.AGENT_DISCARD_WORKSPACE, parentRunId, agentId),
  backupData: (): Promise<void> => ipcRenderer.invoke(IPC.DATA_BACKUP),
  restoreData: (): Promise<RuntimeStatus> => ipcRenderer.invoke(IPC.DATA_RESTORE),
  exportMemoryNotes: (request: import("../shared/memory.generated.js").MemoryExportRequest): Promise<void> => ipcRenderer.invoke(IPC.MEMORY_EXPORT, request),
  memory: <K extends keyof MemoryMethods>(method: K, request: MemoryMethods[K]["request"]): Promise<MemoryMethods[K]["response"]> => ipcRenderer.invoke(IPC.MEMORY_REQUEST, method, request),
  readPlanning: (sessionId: string): Promise<PlanningReadResponse> => ipcRenderer.invoke(IPC.PLANNING_READ, sessionId),
  answerUserInput: (request: AnswerInputRequest): Promise<UserInputRequest> => ipcRenderer.invoke(IPC.PLANNING_ANSWER, request),
  readPlan: (planId: string, reloadFile = false): Promise<PlanDocument> => ipcRenderer.invoke(IPC.PLAN_READ, planId, reloadFile),
  editPlan: (request: PlanEditRequest): Promise<PlanDocument> => ipcRenderer.invoke(IPC.PLAN_EDIT, request),
  openPlan: (planId: string): Promise<void> => ipcRenderer.invoke(IPC.PLAN_OPEN, planId),
  startRun: (
    sessionId: string,
    userInput: string,
    modelId: ModelId,
    reasoningSelection?: ModelReasoningSelection,
    approvalMode?: ApprovalMode,
    references?: string[],
    planning?: RunPlanningOptions,
    remoteFullAccessConnectionId?: string,
  ): Promise<Run> => ipcRenderer.invoke(
    IPC.RUN_START,
    sessionId,
    userInput,
    modelId,
    reasoningSelection,
    approvalMode,
    references,
    planning,
    remoteFullAccessConnectionId,
  ),
  cancelRun: (runId: string): Promise<Run> => ipcRenderer.invoke(IPC.RUN_CANCEL, runId),
  resumeRun: (runId: string): Promise<Run> => ipcRenderer.invoke(IPC.RUN_RESUME, runId),
  readContextUsage: (runId: string): Promise<ContextUsage | null> =>
    ipcRenderer.invoke(IPC.CONTEXT_USAGE, runId),
  readContextDetails: (runId: string): Promise<ContextDetails> => ipcRenderer.invoke(IPC.CONTEXT_DETAILS, runId),
  requestContextCompaction: (runId: string): Promise<ContextCompactionRecord> => ipcRenderer.invoke(IPC.CONTEXT_COMPACT, runId),
  reviseRun: (sourceRunId: string, userInput?: string, references?: string[], approvalMode?: ApprovalMode,
    remoteFullAccessConnectionId?: string): Promise<RunRevisionResult> =>
    ipcRenderer.invoke(IPC.RUN_REVISE, sourceRunId, userInput, references, approvalMode, remoteFullAccessConnectionId),

  // Response actions
  readResponseActionState: (sessionId: string): Promise<ResponseActionState> =>
    ipcRenderer.invoke(IPC.RESPONSE_ACTION_STATE, sessionId),
  setItemFeedback: (
    itemId: string,
    feedback: ResponseFeedbackValue | null,
  ): Promise<ItemFeedbackResult> => ipcRenderer.invoke(IPC.ITEM_SET_FEEDBACK, itemId, feedback),

  // Models
  qoderConnection: (input: QoderConnectionRequest): Promise<QoderConnectionState> => ipcRenderer.invoke(IPC.MODEL_QODER, input),
  discoverCustomModels: (input: CustomProviderRequest): Promise<CustomProviderResult> => ipcRenderer.invoke(IPC.MODEL_DISCOVER_CUSTOM, input),
  listModelPresets: (): Promise<ModelPresetsResult> => ipcRenderer.invoke(IPC.MODEL_PRESETS),
  listModels: (): Promise<ModelListResult> => ipcRenderer.invoke(IPC.MODEL_LIST),
  createModel: (input: ModelCreateInput): Promise<ModelOption> =>
    ipcRenderer.invoke(IPC.MODEL_CREATE, input),
  updateModel: (input: ModelUpdateInput): Promise<ModelOption> =>
    ipcRenderer.invoke(IPC.MODEL_UPDATE, input),
  deleteModel: (id: ModelId): Promise<void> => ipcRenderer.invoke(IPC.MODEL_DELETE, id),
  reorderModels: (modelIds: ModelId[]): Promise<ModelListResult> => ipcRenderer.invoke(IPC.MODEL_REORDER, modelIds),

  // Plugins
  hookConfiguration: (request) => ipcRenderer.invoke(IPC.HOOK_CONFIGURATION, request),
  readHookHistory: (request) => ipcRenderer.invoke(IPC.HOOK_HISTORY, request),
  listPlugins: (): Promise<PluginListResult> => ipcRenderer.invoke(IPC.PLUGIN_LIST),
  builtinPlugins: (request) => ipcRenderer.invoke(IPC.PLUGIN_BUILTIN, request),
  mcpConnection: (request) => ipcRenderer.invoke(IPC.MCP_CONNECTION, request),
  openMcpLogin: (request) => ipcRenderer.invoke(IPC.MCP_LOGIN_OPEN, request),
  importPlugin: (): Promise<PluginRecord | null> => ipcRenderer.invoke(IPC.PLUGIN_IMPORT),
  setPluginEnabled: (pluginId: string, enabled: boolean): Promise<PluginRecord> =>
    ipcRenderer.invoke(IPC.PLUGIN_SET_ENABLED, pluginId, enabled),
  removePlugin: (pluginId: string): Promise<PluginRecord> => ipcRenderer.invoke(IPC.PLUGIN_REMOVE, pluginId),
  setPluginHookTrust: (pluginId: string, contentHash: string, trusted: boolean): Promise<PluginRecord> =>
    ipcRenderer.invoke(IPC.PLUGIN_SET_HOOK_TRUST, pluginId, contentHash, trusted),
  activatePlugin: (pluginId: string, contentHash: string): Promise<PluginRecord> =>
    ipcRenderer.invoke(IPC.PLUGIN_ACTIVATE, pluginId, contentHash),

  // Skills
  listSkills: (scope?: SkillListScope): Promise<SkillListResult> => ipcRenderer.invoke(IPC.SKILL_LIST, scope),
  getResourceStatus: () => ipcRenderer.invoke(IPC.RESOURCE_STATUS),
  retryResource: (request: ResourceRetryRequest) => ipcRenderer.invoke(IPC.RESOURCE_RETRY, request),
  cleanupResources: () => ipcRenderer.invoke(IPC.RESOURCE_CLEANUP),
  readSkillDetail: (qualifiedId: string, scope?: SkillListScope): Promise<SkillDetail> =>
    ipcRenderer.invoke(IPC.SKILL_DETAIL, qualifiedId, scope),
  setSkillEnabled: (qualifiedId: string, enabled: boolean): Promise<SkillMetadata> =>
    ipcRenderer.invoke(IPC.SKILL_SET_ENABLED, qualifiedId, enabled),
  removeSkill: (qualifiedId: string): Promise<SkillRemoval> =>
    ipcRenderer.invoke(IPC.SKILL_REMOVE, qualifiedId),

  // MCP
  listMcpServers: (): Promise<McpListResult> => ipcRenderer.invoke(IPC.MCP_LIST),
  readMcpTools: (request) => ipcRenderer.invoke(IPC.MCP_TOOLS, request),
  readBrowserAgentStatus: (request) => ipcRenderer.invoke(IPC.BROWSER_AGENT_STATUS, request),
  revokeBrowserAgentGrant: (request) => ipcRenderer.invoke(IPC.BROWSER_AGENT_REVOKE, request),
  closeBrowserAgent: () => ipcRenderer.invoke(IPC.BROWSER_AGENT_CLOSE),
  openBrowserAgent: () => ipcRenderer.invoke(IPC.BROWSER_AGENT_OPEN),
  clearBrowserAgentProfile: () => ipcRenderer.invoke(IPC.BROWSER_AGENT_CLEAR),
  setBrowserAgentTarget: (request) => ipcRenderer.invoke(IPC.BROWSER_AGENT_TARGET, request),
  setBrowserAgentExtensionToken: (request) => ipcRenderer.invoke(IPC.BROWSER_AGENT_EXTENSION_TOKEN, request),
  clearBrowserAgentExtensionToken: () => ipcRenderer.invoke(IPC.BROWSER_AGENT_EXTENSION_CLEAR),
  openBrowserExtensionStore: () => ipcRenderer.invoke(IPC.BROWSER_AGENT_EXTENSION_STORE),
  setMcpEnabled: (pluginId: string, serverId: string, enabled: boolean): Promise<McpServerRecord> =>
    ipcRenderer.invoke(IPC.MCP_SET_ENABLED, pluginId, serverId, enabled),
  createMcpServer: (input: McpCreateInput): Promise<McpServerRecord> =>
    ipcRenderer.invoke(IPC.MCP_CREATE, input),
  updateMcpServer: (input: McpUpdateInput): Promise<McpServerRecord> =>
    ipcRenderer.invoke(IPC.MCP_UPDATE, input),
  removeMcpServer: (serverId: string): Promise<McpServerRemoval> =>
    ipcRenderer.invoke(IPC.MCP_REMOVE, serverId),

  // Extensions
  readExtensions: (): Promise<ExtensionSnapshot> => ipcRenderer.invoke(IPC.EXTENSION_READ),
  readExtensionEvents: (afterEventId: number): Promise<EventListResult> =>
    ipcRenderer.invoke(IPC.EXTENSION_READ_EVENTS, afterEventId),

  // Approvals
  listPendingApprovals: (): Promise<ApprovalRequest[]> => ipcRenderer.invoke(IPC.APPROVAL_LIST),
  onApprovalRequest: (callback: (request: ApprovalRequest) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, request: ApprovalRequest) => callback(request);
    ipcRenderer.on(IPC.APPROVAL_REQUESTED_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.APPROVAL_REQUESTED_EVENT, listener);
  },
  respondApproval: (id: string, decision: "approve" | "reject", feedback?: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.APPROVAL_RESPOND, id, decision, feedback),

  // Notifications
  onNotification: (callback: (notification: RuntimeNotification) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, notification: RuntimeNotification) => callback(notification);
    ipcRenderer.on(IPC.RUNTIME_NOTIFICATION_EVENT, listener);
    return () => ipcRenderer.removeListener(IPC.RUNTIME_NOTIFICATION_EVENT, listener);
  },

  // Shortcuts
  onShortcut: (shortcut: AppShortcut, callback: () => void): Unsubscribe => {
    const listener = () => callback();
    ipcRenderer.on(shortcut, listener);
    return () => ipcRenderer.removeListener(shortcut, listener);
  },
  onOpenSession: (callback: (sessionId: string) => void): Unsubscribe => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: unknown) => {
      if (typeof sessionId === "string" && sessionId.length > 0) {
        callback(sessionId);
      }
    };
    ipcRenderer.on(IPC.APP_OPEN_SESSION, listener);
    return () => ipcRenderer.removeListener(IPC.APP_OPEN_SESSION, listener);
  },
};

contextBridge.exposeInMainWorld("eidosRuntime", api);
import type { AutomationExecuteRequest, AutomationHistoryRequest, AutomationRunNowRequest, AutomationResponse } from "../shared/automation.js";
import type { ContextDetails, ContextCompactionRecord } from "../shared/context-management.js";
import type { ResourceRetryRequest } from "../shared/managed-resources.js";
