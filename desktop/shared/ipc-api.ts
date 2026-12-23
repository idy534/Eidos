import type { QoderConnectionRequest, QoderConnectionState } from "./qoder.js";
import type { KeepAwakeSettings } from "./keep-awake.js";
import type { Language, LanguagePreference, LanguageSettings } from "./i18n/language.js";
import type { AppUpdateState } from "./app-update.js";
import type { ProjectUpdateRequest, ProjectCreateFoldersRequest, GitWorkspaceRequest, GitWorkspaceContract, ProjectGitContextBinding } from "./project-workspaces.js";
import type { ResourceCleanupResponse, ResourceStatus, ResourceRetryRequest, ResourceRetryResponse } from "./managed-resources.js";
import type {
  RemoteConnectionAddRequest, RemoteConnectionRequest, RemoteConnectionsResponse, RemoteConnectionTestResponse,
} from "./remote-connections.js";
import type { ShellEnvironmentReadRequest, ShellEnvironmentRefreshRequest, ShellEnvironmentSaveRequest, ShellEnvironmentResponse } from "./shell-environment.js";
import type { GuardrailsReadRequest, GuardrailsSaveRequest, GuardrailsResponse } from "./guardrails.js";
import type { PersonalizationReadRequest, PersonalizationSaveRequest, PersonalizationResponse } from "./personalization.js";
import type { HookActivityPage, HookConfigurationRequest, HookHistoryRequest, HookSourceList } from "./hooks.js";
import type { WebAccessSaveRequest, WebAccessSettings, WebSearchReadRequest, WebSearchSaveRequest, WebSearchResponse, WebSearchOfficialPageRequest } from "./web-search.js";
import type { CustomProviderRequest, CustomProviderResult } from "./custom-models.js";
import type { ChannelResponse, ChannelSaveRequest, ChannelReadRequest } from "./channels.js";
import type { SessionForkRequest } from "./session-fork.generated.js";
import type { AutomationExecuteRequest, AutomationHistoryRequest, AutomationRunNowRequest, AutomationResponse } from "./automation.js";
import type { GoalRequest, GoalView } from "./goals.js";
import type { PersonalMethods } from "./personal.js";
import type { TeamMethods } from "./teams.js";
import type { MemoryMethods } from "./memory.js";
import type { AgentCatalogResponse, AgentChanges, AgentChangesRequest, AgentMessageFromUserRequest, CollaborationState } from "./collaboration.generated.js";
import type { AgentDefinitionDocument, AgentDefinitionSaveRequest, AgentDefinitionRemoveRequest } from "./collaboration.generated.js";
import type { RunPlanningOptions, PlanningReadResponse, AnswerInputRequest, UserInputRequest, PlanDocument, PlanEditRequest } from "./planning.generated.js";
import type { InputDraft, InputPrepareRequest, InputPreview, InputReference } from "./input-context.js";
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
} from "./domain-contracts.js";
import type {
  ItemFeedbackResult,
  ResponseActionState,
  ResponseFeedbackValue,
  RunRevisionResult,
} from "./response-actions.js";

export type Unsubscribe = () => void;

import type { SidebarPinsResponse, SidebarSetPinnedRequest } from "./sidebar.js";
import type { QueuedRunChangeResponse, QueuedRunDeleteRequest, QueuedRunSteerRequest, QueuedRunUpdateRequest, QueuedRunListRequest, QueuedRunListResponse } from "./queued-runs.js";

export interface EidosRuntimeAPI {
  builtinPlugins(request: import("./mcp-connections.js").BuiltinPluginRequest): Promise<import("./mcp-connections.js").BuiltinPluginsResponse>;
  mcpConnection(request: import("./mcp-connections.js").McpConnectionRequest): Promise<import("./mcp-connections.js").McpConnectionState>;
  openMcpLogin(request: import("./mcp-connections.js").McpConnectionRequest): Promise<void>;
  readWorkspaceFileForFind(request: import("./search.js").FileFindRequest): Promise<WorkspaceFilePreview>;
  searchSessions(request: import("./search.js").SearchRequest): Promise<import("./search.js").SearchResponse>;
  readSessionAround(request: import("./search.js").ReadAroundRequest): Promise<SessionSnapshot>;
  listRemoteConnections(): Promise<RemoteConnectionsResponse>;
  addRemoteConnection(request: RemoteConnectionAddRequest): Promise<RemoteConnectionsResponse>;
  removeRemoteConnection(request: RemoteConnectionRequest): Promise<RemoteConnectionsResponse>;
  testRemoteConnection(request: RemoteConnectionRequest): Promise<RemoteConnectionTestResponse>;
  readShellEnvironment(request?: ShellEnvironmentReadRequest): Promise<ShellEnvironmentResponse>;
  readGuardrails(request?: GuardrailsReadRequest): Promise<GuardrailsResponse>;
  saveGuardrails(request: GuardrailsSaveRequest): Promise<GuardrailsResponse>;
  readPersonalization(request?: PersonalizationReadRequest): Promise<PersonalizationResponse>;
  savePersonalization(request: PersonalizationSaveRequest): Promise<PersonalizationResponse>;
  saveShellEnvironment(request: ShellEnvironmentSaveRequest): Promise<ShellEnvironmentResponse>;
  refreshShellEnvironment(request?: ShellEnvironmentRefreshRequest): Promise<ShellEnvironmentResponse>;
  readWebAccess(): Promise<WebAccessSettings>;
  saveWebAccess(request: WebAccessSaveRequest): Promise<WebAccessSettings>;
  readWebSearch(request?: WebSearchReadRequest): Promise<WebSearchResponse>;
  saveWebSearch(request: WebSearchSaveRequest): Promise<WebSearchResponse>;
  openWebSearchOfficialPage(request: WebSearchOfficialPageRequest): Promise<void>;
  readChannel(request?: ChannelReadRequest): Promise<ChannelResponse>;
  saveChannel(request: ChannelSaveRequest): Promise<ChannelResponse>;
  automation(request: AutomationExecuteRequest): Promise<AutomationResponse>;
  goal(request: GoalRequest): Promise<GoalView>;
  personal<K extends keyof PersonalMethods>(method: K, request: PersonalMethods[K]["request"]): Promise<PersonalMethods[K]["response"]>;
  team<K extends keyof TeamMethods>(method: K, request: TeamMethods[K]["request"]): Promise<TeamMethods[K]["response"]>;
  automationHistory(request: AutomationHistoryRequest): Promise<AutomationResponse>;
  automationRunNow(request: AutomationRunNowRequest): Promise<AutomationResponse>;
  backupData(): Promise<void>;
  restoreData(): Promise<RuntimeStatus>;
  exportMemoryNotes(request: import("./memory.generated.js").MemoryExportRequest): Promise<void>;
  memory<K extends keyof MemoryMethods>(method: K, request: MemoryMethods[K]["request"]): Promise<MemoryMethods[K]["response"]>;

  // Runtime
  getStatus(): Promise<RuntimeStatus>;
  getHealth(): Promise<RuntimeHealth>;
  restartRuntime(): Promise<RuntimeStatus>;
  readKeepAwake(): Promise<KeepAwakeSettings>;
  saveKeepAwake(settings: KeepAwakeSettings): Promise<KeepAwakeSettings>;
  /** Interface language the window was opened with; readLanguageSettings() reports later changes. */
  readonly initialLanguage: Language;
  readLanguageSettings(): Promise<LanguageSettings>;
  saveLanguagePreference(preference: LanguagePreference): Promise<LanguageSettings>;
  onLanguageChange(callback: (language: Language) => void): Unsubscribe;

  // Application update
  getAppUpdateState(): Promise<AppUpdateState>;
  checkAppUpdate(): Promise<AppUpdateState>;
  downloadAppUpdate(): Promise<AppUpdateState>;
  cancelAppUpdate(): Promise<AppUpdateState>;
  installAppUpdate(): Promise<AppUpdateState>;
  openAppUpdateRelease(): Promise<void>;
  onAppUpdateState(callback: (state: AppUpdateState) => void): Unsubscribe;
  setThemeSource(source: "system" | "light" | "dark"): Promise<void>;
  exportDiagnostics(): Promise<boolean>;

  // Workspace
  selectWorkspace(): Promise<string | null>;
  listWorkspaceDirectory(
    sessionId: string,
    path: string,
    limit?: number,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceDirectoryListing>;
  findWorkspaceFiles(
    sessionId: string,
    query: string,
    limit?: number,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFileSearchResult>;
  prepareWorkspacePreview(
    sessionId: string,
    path: string,
    version?: string,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<string | null>;
  releaseWorkspacePreview(url: string): Promise<void>;
  openBrowser(
    sessionId: string,
    browserId: string,
    url: string,
    workspaceRoot?: string,
  ): Promise<import("./domain-contracts.js").BrowserPageState>;
  setBrowserBounds(sessionId: string, browserId: string, bounds: import("./domain-contracts.js").BrowserBounds | null): Promise<void>;
  closeBrowser(sessionId: string, browserId: string): Promise<void>;
  stopBrowser(sessionId: string, browserId: string): Promise<void>;
  readBrowserState(sessionId: string, browserId: string): Promise<import("./domain-contracts.js").BrowserPageState>;
  browserGoBack(sessionId: string, browserId: string): Promise<import("./domain-contracts.js").BrowserPageState>;
  browserGoForward(sessionId: string, browserId: string): Promise<import("./domain-contracts.js").BrowserPageState>;
  onBrowserState(callback: (event: import("./domain-contracts.js").BrowserStateEvent) => void): Unsubscribe;
  annotateBrowser(sessionId: string, browserId: string): Promise<import("./domain-contracts.js").BrowserAnnotation>;
  readWorkspaceFilePreview(
    sessionId: string,
    path: string,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFilePreview>;
  openWorkspacePathInEditor(sessionId: string, path: string, rootId?: string): Promise<void>;
  showItemInFolder(path: string): Promise<void>;
  openPath(path: string): Promise<void>;

  // User terminal
  createTerminal(sessionId: string, workspaceRoot?: string, projectId?: string, preferredShell?: string): Promise<TerminalSessionInfo>;
  writeTerminal(terminalId: string, data: string): Promise<void>;
  resizeTerminal(terminalId: string, columns: number, rows: number): Promise<void>;
  closeTerminal(terminalId: string): Promise<void>;
  onTerminalData(callback: (event: TerminalDataEvent) => void): Unsubscribe;
  onTerminalExit(callback: (event: TerminalExitEvent) => void): Unsubscribe;

  // Sessions
  listSidebarPins(): Promise<SidebarPinsResponse>;
  updateQueuedRun(request: QueuedRunUpdateRequest): Promise<QueuedRunChangeResponse>;
  listQueuedRuns(request: QueuedRunListRequest): Promise<QueuedRunListResponse>;
  steerQueuedRun(request: QueuedRunSteerRequest): Promise<QueuedRunChangeResponse>;
  deleteQueuedRun(request: QueuedRunDeleteRequest): Promise<QueuedRunChangeResponse>;
  setSidebarPinned(request: SidebarSetPinnedRequest): Promise<SidebarPinsResponse>;
  createProject(name: string | undefined, workspaceRoot: string): Promise<Project>;
  listProjects(): Promise<ProjectListResult>;
  createProjectFolders(request: ProjectCreateFoldersRequest): Promise<Project>;
  repositoryGit(request: GitWorkspaceRequest): Promise<GitWorkspaceContract["response"]>;
  readProject(projectId: string): Promise<Project>;
  updateProject(request: ProjectUpdateRequest): Promise<Project>;
  deleteProject(projectId: string): Promise<DeleteProjectResult>;
  listSessions(cursor?: string): Promise<SessionListResult>;
  readSession(sessionId: string, options?: { itemLimit?: number; beforeItemId?: string }): Promise<SessionSnapshot>;
  readToolText(sessionId: string, toolCallId: string, field: "diff" | "result" | "content", sha256: string, offset?: number): Promise<ToolTextPage>;
  listEvents(sessionId: string, afterEventId: number): Promise<EventListResult>;
  createSession(
    workspaceRoot: string | null,
    options?: {
      projectId?: string;
      workspaceNameHint?: string;
      remoteConnectionId?: string;
      executionMode?: "local" | "worktree";
      baseRef?: string;
      includeLocalChanges?: boolean;
    },
  ): Promise<Session>;
  forkSession(request: SessionForkRequest): Promise<Session>;
  createSessionBranch(sessionId: string, branch: string): Promise<CreateBranchResult>;
  handoffSession(
    sessionId: string,
    target: "local" | "worktree",
  ): Promise<SessionHandoffResult>;
  restoreSessionWorktree(sessionId: string): Promise<SessionRestoreWorktreeResult>;
  readWorktreeSettings(): Promise<WorktreeSettings>;
  updateWorktreeSettings(input: {
    automaticCleanup: boolean;
    managedWorktreeLimit: number;
  }): Promise<WorktreeSettings>;
  readProjectGitContext(target: string | ProjectGitContextBinding): Promise<ProjectGitContext>;
  renameSession(sessionId: string, title: string): Promise<Session>;
  deleteSession(sessionId: string): Promise<DeleteSessionResult>;
  readSessionGitStatus(sessionId: string): Promise<SessionGitStatus>;
  readSessionGitDiff(
    sessionId: string,
    scope: GitDiffScope,
    path?: string,
    compareRef?: string,
  ): Promise<SessionGitDiff>;
  switchSessionGitBranch(
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  createSessionGitBranch(
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  stageSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  unstageSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  discardSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  stageSessionGitHunk(
    sessionId: string,
    patch: string,
    reverse: boolean,
    operationId: string,
  ): Promise<SessionGitMutationResult>;
  suggestSessionGitCommitMessage(
    sessionId: string,
    includeUnstaged?: boolean,
    modelId?: string,
  ): Promise<SessionGitSuggestCommitMessageResult>;
  commitSessionGit(
    sessionId: string,
    message: string,
    operationId: string,
  ): Promise<SessionGitCommitResult>;
  listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]>;
  rewindCheckpoint(
    sessionId: string,
    checkpointId: string,
    operationId?: string,
  ): Promise<CheckpointRewindResult>;
  listReviewComments(
    sessionId: string,
    path?: string,
    scope?: GitDiffScope,
  ): Promise<ReviewComment[]>;
  createReviewComment(
    sessionId: string,
    input: ReviewCommentCreateInput,
    operationId: string,
  ): Promise<ReviewComment>;
  deleteReviewComment(
    sessionId: string,
    commentId: string,
    operationId: string,
  ): Promise<string>;
  readSessionGitRemoteStatus(sessionId: string): Promise<GitRemoteStatus>;
  fetchSessionGit(
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitFetchResult>;
  pullSessionGit(sessionId: string, operationId: string): Promise<GitPullResult>;
  pushSessionGit(
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitPushResult>;
  mergeSessionGit(
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitMergeResult>;
  abortSessionGitMerge(
    sessionId: string,
    operationId: string,
  ): Promise<GitMergeResult>;
  rebaseSessionGit(
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitRebaseResult>;
  continueSessionGitRebase(
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult>;
  abortSessionGitRebase(
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult>;

  onInputQuote(callback: (text: string) => void): Unsubscribe;
  pickInputPaths(directory?: boolean): Promise<string[]>;
  inputPathForFile(file: File): string;
  prepareInput(request: InputPrepareRequest): Promise<InputReference>;
  readInput(id: string): Promise<InputPreview>;
  prepareInputPreview(id: string): Promise<string>;
  /** A preview URL for one saved tool image; release it with releaseInputPreview. */
  prepareToolContentPreview(sessionId: string, toolCallId: string, index: number): Promise<string>;
  releaseInputPreview(url: string): Promise<void>;
  /** Pastes the clipboard bitmap, or with `source` an image file the clipboard lists. */
  pasteInputImage(source?: string): Promise<InputReference | null>;
  readInputDraft(key: string): Promise<InputDraft>;
  writeInputDraft(key: string, draft: InputDraft): Promise<InputDraft>;

  listAgentTypes(): Promise<AgentCatalogResponse>;
  readAgentDefinition(source: string): Promise<AgentDefinitionDocument>;
  saveAgentDefinition(request: AgentDefinitionSaveRequest): Promise<AgentDefinitionDocument>;
  removeAgentDefinition(request: AgentDefinitionRemoveRequest): Promise<AgentCatalogResponse>;
  readAgents(sessionId: string): Promise<CollaborationState>;
  stopAgent(parentRunId: string, agentId: string): Promise<CollaborationState>;
  readBackgroundTasks(sessionId: string, cursor?: string): Promise<import("./background-tasks.js").BackgroundTaskList>;
  stopBackgroundTask(runId: string, toolCallId: string): Promise<import("./background-tasks.js").BackgroundTaskSummary>;
  moveShellToBackground(runId: string, toolCallId: string): Promise<import("./background-tasks.js").BackgroundTaskPromoteResult>;
  messageAgent(request: AgentMessageFromUserRequest): Promise<CollaborationState>;
  readAgentChanges(request: AgentChangesRequest): Promise<AgentChanges>;
  discardAgentWorkspace(parentRunId: string, agentId: string): Promise<CollaborationState>;

  readPlanning(sessionId: string): Promise<PlanningReadResponse>;
  answerUserInput(request: AnswerInputRequest): Promise<UserInputRequest>;
  readPlan(planId: string, reloadFile?: boolean): Promise<PlanDocument>;
  editPlan(request: PlanEditRequest): Promise<PlanDocument>;
  openPlan(planId: string): Promise<void>;

  // Runs
  startRun(
    sessionId: string,
    userInput: string,
    modelId: ModelId,
    reasoningSelection?: ModelReasoningSelection,
    approvalMode?: ApprovalMode,
    references?: string[],
    planning?: RunPlanningOptions,
    remoteFullAccessConnectionId?: string,
  ): Promise<Run>;
  cancelRun(runId: string): Promise<Run>;
  resumeRun(runId: string): Promise<Run>;
  readContextUsage(runId: string): Promise<ContextUsage | null>;
  readContextDetails(runId: string): Promise<ContextDetails>;
  requestContextCompaction(runId: string): Promise<ContextCompactionRecord>;
  reviseRun(sourceRunId: string, userInput?: string, references?: string[], approvalMode?: ApprovalMode,
    remoteFullAccessConnectionId?: string): Promise<RunRevisionResult>;

  // Response actions
  readResponseActionState(sessionId: string): Promise<ResponseActionState>;
  setItemFeedback(
    itemId: string,
    feedback: ResponseFeedbackValue | null,
  ): Promise<ItemFeedbackResult>;

  // Models
  qoderConnection(input: QoderConnectionRequest): Promise<QoderConnectionState>;
  discoverCustomModels(input: CustomProviderRequest): Promise<CustomProviderResult>;
  listModelPresets(): Promise<ModelPresetsResult>;
  listModels(): Promise<ModelListResult>;
  createModel(input: ModelCreateInput): Promise<ModelOption>;
  updateModel(input: ModelUpdateInput): Promise<ModelOption>;
  deleteModel(id: ModelId): Promise<void>;
  reorderModels(modelIds: ModelId[]): Promise<ModelListResult>;

  // Approvals
  listPendingApprovals(): Promise<ApprovalRequest[]>;
  respondApproval(id: string, decision: "approve" | "reject", feedback?: string): Promise<boolean>;

  // Extensions
  hookConfiguration(request: HookConfigurationRequest): Promise<HookSourceList>;
  readHookHistory(request: HookHistoryRequest): Promise<HookActivityPage>;
  listPlugins(): Promise<PluginListResult>;
  importPlugin(): Promise<PluginRecord | null>;
  setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginRecord>;
  setPluginHookTrust(pluginId: string, contentHash: string, trusted: boolean): Promise<PluginRecord>;
  /** Enables the reviewed version and grants its Hook trust and local MCP consent together. */
  activatePlugin(pluginId: string, contentHash: string): Promise<PluginRecord>;
  removePlugin(pluginId: string): Promise<PluginRecord>;

  listSkills(scope?: SkillListScope): Promise<SkillListResult>;
  getResourceStatus(): Promise<ResourceStatus>;
  retryResource(request: ResourceRetryRequest): Promise<ResourceRetryResponse>;
  cleanupResources(): Promise<ResourceCleanupResponse>;
  readSkillDetail(qualifiedId: string, scope?: SkillListScope): Promise<SkillDetail>;
  setSkillEnabled(qualifiedId: string, enabled: boolean): Promise<SkillMetadata>;
  removeSkill(qualifiedId: string): Promise<SkillRemoval>;

  listMcpServers(): Promise<McpListResult>;
  readMcpTools(request: import("./mcp-details.js").McpToolsRequest): Promise<import("./mcp-details.js").McpToolsResponse>;
  readBrowserAgentStatus(request: import("./browser.js").BrowserStatusRequest): Promise<import("./browser.js").BrowserStatus>;
  revokeBrowserAgentGrant(request: import("./browser.js").BrowserGrantRevokeRequest): Promise<import("./browser.js").BrowserGrantRevokeResponse>;
  closeBrowserAgent(): Promise<import("./browser.js").BrowserCloseResponse>;
  openBrowserAgent(): Promise<import("./browser.js").BrowserOpenResponse>;
  clearBrowserAgentProfile(): Promise<import("./browser.js").BrowserClearResponse>;
  setBrowserAgentTarget(request: import("./browser.js").BrowserTargetRequest): Promise<import("./browser.js").BrowserTargetResponse>;
  /** Saves the Playwright Extension token; Runtime keeps it outside SQLite and never returns it. */
  setBrowserAgentExtensionToken(request: import("./browser.js").BrowserExtensionTokenRequest): Promise<import("./browser.js").BrowserExtensionTokenResponse>;
  clearBrowserAgentExtensionToken(): Promise<import("./browser.js").BrowserExtensionTokenResponse>;
  /** Opens the Playwright Extension page in the Chrome Web Store with the system browser. */
  openBrowserExtensionStore(): Promise<void>;
  setMcpEnabled(pluginId: string, serverId: string, enabled: boolean): Promise<McpServerRecord>;
  createMcpServer(input: McpCreateInput): Promise<McpServerRecord>;
  updateMcpServer(input: McpUpdateInput): Promise<McpServerRecord>;
  removeMcpServer(serverId: string): Promise<McpServerRemoval>;

  readExtensions(): Promise<ExtensionSnapshot>;
  readExtensionEvents(afterEventId: number): Promise<EventListResult>;

  // Events
  onStatus(callback: (status: RuntimeStatus) => void): Unsubscribe;
  onNotification(callback: (notification: RuntimeNotification) => void): Unsubscribe;
  onApprovalRequest(callback: (approval: ApprovalRequest) => void): Unsubscribe;
  onShortcut(shortcut: AppShortcut, callback: () => void): Unsubscribe;
  onOpenSession(callback: (sessionId: string) => void): Unsubscribe;
}
import type { ContextDetails, ContextCompactionRecord } from "./context-management.js";
