import type { QoderModelSettings } from "./qoder.js";
import type { GitContextResponseDto, ProjectDto as GeneratedProject, ProjectRootDto } from "./project-workspaces.generated.js";
import type { CustomModelSettings } from "./custom-models.js";
import type { HookActivity, PluginCompatibility, PluginHookReview } from "./hooks.js";
import type { PluginPresentation } from "./plugins.js";
import type { ContextCompactionActivity, ModelRetryActivity } from "./context.generated.js";
import type { SessionForkSource, InheritedHistoryEntry } from "./session-fork.generated.js";
import type { ModelId } from "./constants.js";
import type { RunTermination } from "./run-termination.generated.js";
import type { TodoListSnapshot } from "./todos.generated.js";
import { IPC } from "./ipc-channels.js";

export type { ModelId };

export interface RuntimeHealth {
  state: "ready" | "health_only";
  code?: string;
}

export type RuntimeStatus =
  | { state: "starting" }
  | {
      state: "ready";
      protocolVersion: number;
      runtimeVersion: string;
      runShell: boolean;
      modelConfigured: boolean;
      storageHealth: RuntimeHealth;
    }
  | { state: "error"; message: string };

export interface SessionWorktree {
  worktreeId: string;
  projectId: string;
  repositoryRoot: string;
  worktreeRoot: string;
  baseRef: string;
  baseCommit: string;
  branch: string | null;
  state: "active" | "missing" | "invalid" | "deleted";
}

export interface SessionProject {
  id: string;
  name?: string;
  workspaceRoot: string;
  gitAvailable: boolean;
}

export type Project = Omit<GeneratedProject, "name"> & { name?: string };

export interface Session {
  remoteConnection?: import("./remote-connections.generated.js").RemoteConnectionTarget;
  roots?: ProjectRootDto[];
  forkedFrom?: SessionForkSource;
  automationOrigin?: import("./automation.generated.js").AutomationOrigin;
  id: string;
  workspaceRoot: string;
  executionMode?: "local" | "worktree";
  associatedWorktreeId?: string;
  worktreeRestoreAvailable?: boolean;
  /** True when the conversation is not associated with a user project. */
  projectless?: boolean;
  /** Optional only while older persisted event fixtures are read. */
  project?: SessionProject;
  worktree?: SessionWorktree;
  title?: string;
  activeRunStatus?: "queued" | "running" | "waiting_input"
    | "waiting_agents"
    | "waiting_approval" | "finalizing" | undefined;
  taskStatus: "new" | "in_progress" | "completed" | "failed" | "canceled";
  createdAt: number;
  updatedAt: number;
}

export interface SessionHandoffResult extends Session {
  sessionId: string;
  worktreeId: string | null;
}

export interface SessionRestoreWorktreeResult extends Session {
  sessionId: string;
  worktreeId: string;
}

export interface WorktreeSettings {
  automaticCleanup: boolean;
  managedWorktreeLimit: number;
  updatedAt: number;
}

export interface SessionListResult {
  items: Session[];
  nextCursor?: string;
}

export interface DeleteSessionResult {
  deletedSessionId: string;
}

export interface ProjectListResult {
  items: Project[];
}

export interface DeleteProjectResult {
  deletedProjectId: string;
}

export interface CreateBranchResult {
  sessionId: string;
  worktreeId: string;
  branch: string;
  head: string;
}

export type GitDiffScope = "head" | "baseline";

export interface SessionGitFileStat {
  path: string;
  additions: number;
  deletions: number;
  statsIncomplete: boolean;
}

export interface SessionGitStatus {
  worktreeId: string | null;
  branch: string | null;
  head: string;
  baseRef: string | null;
  baseCommit: string | null;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictCount: number;
  stagedFiles: string[];
  unstagedFiles: string[];
  untrackedFiles: string[];
  conflictFiles: string[];
  observedAt: number;
}

export interface SessionGitMutationResult {
  head: string;
  branch: string | null;
  status: SessionGitStatus;
}

export interface SessionGitCommitResult extends SessionGitMutationResult {
  commit: string;
}

export interface SessionGitSuggestCommitMessageResult {
  message: string;
  source: "heuristic" | "model";
}

export interface SessionCheckpoint {
  id: string;
  runId: string;
  itemOrdinal: number;
  creationSeq: number;
  workspaceIdentityHash: string;
  gitHead: string | null;
  gitSnapshotId: string | null;
  reconciliationRequired: boolean;
  createdAt: number;
}

export interface CheckpointRewindResult {
  checkpointId: string;
  sessionId: string;
  runId: string;
  gitHead: string;
  restoredAt: number;
}

export interface GitRemoteStatus {
  branch: string | null;
  remotes: Array<{ name: string }>;
  upstream: { remote: string; branch: string } | null;
  ahead: number | null;
  behind: number | null;
}

export interface GitFetchResult extends GitRemoteStatus {
  remote: string;
  head: string;
}

export interface GitPullResult extends GitFetchResult {
  status: SessionGitStatus;
}

export type GitPushResult = GitPullResult;

export interface GitMergeResult extends SessionGitMutationResult {
  operationState: "none" | "merge" | "rebase";
  conflictFiles: string[];
}

export type GitRebaseResult = GitMergeResult;

export type ProjectGitContext = GitContextResponseDto;

export interface SessionGitDiff {
  scope: GitDiffScope;
  compareRef: string | null;
  baseCommit: string | null;
  head: string;
  dirty: boolean;
  changedFiles: string[];
  unifiedDiff: string;
  diffHash: string;
  truncated: boolean;
  additions: number;
  deletions: number;
  statsIncomplete: boolean;
  fileStats: SessionGitFileStat[];
  observedAt: number;
}

export interface ReviewComment {
  id: string;
  sessionId: string;
  path: string;
  scope: GitDiffScope;
  side: "old" | "new";
  line: number;
  body: string;
  baseHead: string;
  diffHash: string;
  status: "active" | "stale";
  createdAt: number;
  updatedAt: number;
}

export interface ReviewCommentCreateInput {
  commentId: string;
  path: string;
  scope: GitDiffScope;
  side: "old" | "new";
  line: number;
  body: string;
  baseHead: string;
  diffHash: string;
}

export interface WorkspaceDirectoryEntry {
  name: string;
  relativePath: string;
  kind: "file" | "directory";
  sizeBytes?: number;
}

export interface WorkspaceDirectoryListing {
  path: string;
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export interface WorkspaceFileSearchResult {
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export interface WorkspaceFilePreview {
  path: string;
  kind: "text" | "markdown" | "code" | "image" | "pdf" | "html" | "unavailable";
  sizeBytes: number;
  truncated: boolean;
  content?: string;
  language?: string;
  reason?: "binary" | "unsupported";
  version?: string;
  mimeType?: string;
}

export interface TerminalSessionInfo {
  terminalId: string;
  sessionId: string;
}

export interface TerminalDataEvent {
  terminalId: string;
  data: string;
}

export interface TerminalExitEvent {
  terminalId: string;
  exitCode: number;
  signal?: number;
}

export type ApprovalMode = "manual" | "auto_review" | "full_access";

export interface Run {
  hookActivity?: HookActivity[];
  channelOrigin?: import("./channels.generated.js").ChannelOrigin;
  goalOrigin?: import("./goals.generated.js").GoalRunOrigin;
  teamOrigin?: import("./teams.generated.js").TeamRunOrigin;
  automationOrigin?: import("./automation.generated.js").AutomationOrigin;
  inherited?: boolean;
  approvalMode?: ApprovalMode;
  workMode?: "execute" | "plan";
  id: string;
  sessionId: string;
  userInput?: string;
  status:
    | "queued"
    | "running"
    | "waiting_input"
    | "waiting_agents"
    | "waiting_approval"
    | "finalizing"
    | "stopped"
    | "succeeded"
    | "failed"
    | "canceled"
    | "interrupted";
  runtimeState?:
    | "queued"
    | "thinking"
    | "tool_executing"
    | "waiting_input"
    | "waiting_approval"
    | "finalizing"
    | "terminal";
  modelId: ModelId;
  remoteModelId?: string;
  allowedActions?: Array<"cancel" | "approve" | "reject">;
  modelStepCount: number;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  completedAt?: number;
  errorCode?: string;
  cancelRequestedAt?: number;
  cancelCompletedAt?: number;
  cancelFailureCode?: string;
  stopReason?: string;
  /** The Run answered and keeps working when a background command ends. */
  waitingFor?: "background_tasks";
  termination?: RunTermination;
  sideEffectsMayExist?: boolean;
  reconciliationRequired?: boolean;
  extensionSnapshot?: Record<string, unknown>;
  activatedTools?: string[];
}

export interface ContextUsage {
  activeTokens: number;
  windowTokens: number;
  percentUsed: number;
  source: "provider" | "estimated";
  updatedAt?: number;
}

export interface ToolProvenance {
  kind: "builtin" | "skill" | "mcp";
  sourceId: string;
  sourceVersion: string;
  contentHash: string;
  pluginId?: string;
  serverId?: string;
  skillId?: string;
  /** MCP tool's human title; display only. */
  displayTitle?: string;
}

/** A saved tool image the feed can show; bytes are read through Runtime. */
export interface ToolAttachment {
  index: number;
  kind: "image";
  mime?: string;
  bytes?: number;
}

export interface ToolContentChunk {
  data: string;
  mimeType: string;
  sizeBytes: number;
  nextOffset: number;
  complete: boolean;
  sha256: string;
}

export interface ToolApprovalReview {
  source: "model" | "mode" | "manual" | "hook";
  decision: "approve" | "reject";
  reasonCode: string;
  rationale: string;
  risk: "low" | "medium" | "high" | "critical" | "unknown";
  durationMs?: number;
}

export interface ToolCall {
  id: string;
  itemId: string;
  modelStepIndex: number;
  batchOrder: number;
  providerCallId: string;
  toolName: string;
  status: "running" | "completed" | "failed" | "canceled";
  payloadKind?: "function" | "custom";
  argumentsJson?: string;
  displayIntent?: string;
  displayCommand?: string;
  resultJson?: string;
  approvalStatus?: "pending" | "resolved" | "canceled";
  approvalDecision?: "approve" | "reject";
  approvalFeedback?: string;
  approvalReview?: ToolApprovalReview;
  changeDiff?: string;
  changeDiffBytes?: number;
  changeDiffHash?: string;
  resultBytes?: number;
  resultHash?: string;
  baseSha256?: string;
  provenance?: ToolProvenance;
  toolSetHash?: string;
  startedAt: number;
  completedAt?: number;
}

export interface ToolTextPage {
  content: string;
  nextOffset: number;
  totalCharacters: number;
  sha256: string;
}

export interface Item {
  inherited?: boolean;
  references?: import("./input-context.js").InputReference[];
  id: string;
  sessionId: string;
  runId: string;
  ordinal: number;
  modelStepIndex?: number;
  kind: "user_message" | "assistant_message" | "file_change" | "command_execution" | "tool_call";
  status: "in_progress" | "completed" | "failed" | "declined" | "canceled";
  createdAt: number;
  content?: string;
  contentBytes?: number;
  contentHash?: string;
  incomplete?: boolean;
  completedAt?: number;
  toolCall?: ToolCall;
}

export interface DeclaredOutputSummary {
  path: string;
  executionRoot: string;
  version: string;
  sizeBytes: number;
  runId: string;
  itemId: string;
  title?: string;
}

export interface SessionSnapshot {
  contextCompactions?: ContextCompactionActivity[];
  modelRetries?: ModelRetryActivity[];
  inheritedHistory?: InheritedHistoryEntry[];
  session: Session;
  runs: Run[];
  items: Item[];
  stepResolutions: StepResolutionReview[];
  previousItemId?: string;
  throughEventId?: number;
  declaredOutputs?: DeclaredOutputSummary[];
  /** Step list of the latest started Run, sent only with the newest page. */
  currentTodoList?: TodoListSnapshot;
}

export interface RuleSourceReview {
  absolutePath: string;
  relativePath: string;
  filename: string;
  contentHash: string;
  byteCount: number;
  includedByteCount: number;
  directoryLevel: number;
  selectionReason: "eidos_override" | "eidos_native" | "compatibility_fallback";
  truncated: boolean;
}

export interface ShadowedRuleReview {
  absolutePath: string;
  relativePath: string;
  filename: string;
  directoryLevel: number;
  reason: "higher_precedence_candidate_selected";
}

export interface RuleResolutionWarning {
  code: "RULE_BUDGET_TRUNCATED" | "RULE_READ_ERROR" | "RULE_PATH_OUTSIDE_WORKSPACE";
  path: string;
  message: string;
}

export interface StepResolutionReview {
  id: string;
  stepId: string;
  runId: string;
  stepOrdinal: number;
  snapshotHash: string;
  requestHash: string;
  ruleSnapshotId: string;
  ruleSnapshotHash: string;
  rules: RuleSourceReview[];
  shadowed: ShadowedRuleReview[];
  warnings: RuleResolutionWarning[];
}

export interface RuntimeEvent {
  eventContractVersion: 1;
  eventId: number;
  eventType: string;
  occurredAt: number;
  sessionId?: string;
  runId?: string;
  payload: Record<string, unknown>;
}

export interface EventListResult {
  items: RuntimeEvent[];
  hasMore: boolean;
  throughEventId: number;
}

export type ModelReasoningSelection =
  | "none"
  | "thinking"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface ModelReasoning {
  defaultSelection: ModelReasoningSelection;
  selections: ModelReasoningSelection[];
}

export interface ModelOption {
  qoder?: QoderModelSettings | null;
  custom?: CustomModelSettings | null;
  modelId?: string | null;
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
  inputModalities?: readonly ("text" | "image" | "audio" | "video")[] | null;
  id: ModelId;
  name: string;
  vendor: string;
  provider: string;
  url?: string | null;
  supportsToolCall: boolean;
  supportsImages: boolean;
  supportsReasoning: boolean;
  reasoning?: ModelReasoning | null;
  apiKey?: string;
}

export interface ModelListResult {
  models: ModelOption[];
  defaultModelId?: ModelId | null;
}

export interface ModelPresetModel extends Omit<ModelOption, "vendor" | "provider"> {}

export interface ModelProviderPreset {
  id: "deepseek" | "minimax" | "kimi" | "zhipu" | "volcengine" | "openai" | "anthropic" | "gemini";
  name: string;
  models: ModelPresetModel[];
}

export interface ModelPresetsResult {
  providers: ModelProviderPreset[];
}

export interface ModelCreateInput {
  provider: ModelProviderPreset["id"] | "custom" | "qoder";
  qoder?: QoderModelSettings;
  custom?: CustomModelSettings;
  modelId: ModelId;
  apiKey?: string;
}

export interface ModelUpdateInput extends Omit<ModelCreateInput, "apiKey"> {
  id: ModelId;
  apiKey?: string;
}

export interface ApprovalDecision {
  decision: "approve" | "reject";
  feedback?: string;
}

interface ApprovalRequestBase {
  id: string;
  sessionId: string;
  runId: string;
  itemId: string;
  toolCallId: string;
  summary: string;
  reviewFallback?: string | undefined;
  requiresHumanConfirmation?: boolean | undefined;
  riskWarning?: string | undefined;
}

export interface ApprovalFileSystemAccess {
  path: string;
  access: "read" | "write" | "execute" | "deny";
  recursive: boolean;
}

export interface FileApprovalRequest extends ApprovalRequestBase {
  kind: "file_change";
  diff: string;
  diffBytes?: number | undefined;
  diffHash?: string | undefined;
  sandboxPermissions?: "use_default" | "with_additional_permissions" | "require_escalated" | undefined;
  additionalFileSystemAccess?: ApprovalFileSystemAccess[] | undefined;
  /** "run": the approved path scope also covers later writes in this task. */
  grantScope?: "run" | undefined;
}

export interface CommandApprovalRequest extends ApprovalRequestBase {
  remoteTarget?: import("./remote-connections.generated.js").RemoteConnectionTarget | undefined;
  kind: "command_execution";
  command: string;
  displayIntent?: string | undefined;
  cwd: string;
  networkEnabled: boolean;
  timeoutSeconds: number;
  executionMode?: "default_sandbox" | "expanded_sandbox" | "unsandboxed";
  sandboxPermissions?: "use_default" | "with_additional_permissions" | "require_escalated";
  additionalReadAccess?: string[];
  additionalWriteAccess?: string[];
  additionalExecutableAccess?: string[];
  additionalFileSystemAccess?: ApprovalFileSystemAccess[] | undefined;
  reason?: string;
  escalationReason?: string;
  attemptOrdinal?: 0 | 1;
  /** "run": the approved network or Git metadata access covers later commands in this task. */
  grantScope?: "run" | undefined;
}

/** `browser` is reserved for the bundled browser plugin; manual servers cannot choose it. */
export type McpPermissionProfile = "connector" | "workspace_read" | "browser";

export interface ExternalToolApprovalRequest extends ApprovalRequestBase {
  kind: "external_tool";
  toolName: string;
  arguments: Record<string, unknown>;
  provenance: ToolProvenance;
  permissionProfile: McpPermissionProfile;
  timeoutSeconds: number;
  envNames: string[];
  /** "run": later calls of this tool in this task are not asked again. */
  grantScope?: "run" | undefined;
}

/** Lets the whole Session operate the shared Eidos Chrome until the user revokes it. */
export interface BrowserAccessApprovalRequest extends ApprovalRequestBase {
  kind: "browser_access";
  toolName: string;
  arguments: Record<string, unknown>;
  grantScope: "session";
  /** "default" is the Eidos Chrome profile; "user" is the user's everyday Chrome. */
  profile: "default" | "user";
  access: "interact";
  provenance: ToolProvenance;
  permissionProfile: McpPermissionProfile;
  timeoutSeconds: number;
}

export interface NetworkApprovalRequest extends ApprovalRequestBase {
  kind: "network_access";
  toolName: string;
  hosts: string[];
  target: string;
  /** "run": later reads of these hosts by this tool in this task are not asked again. */
  grantScope?: "run" | undefined;
}

export interface PermissionApprovalRequest extends ApprovalRequestBase {
  kind: "permission_request";
  grantScope: "run";
  permissions: {
    network?: { enabled: boolean } | undefined;
    fileSystem?: { path: string; access: "read" | "write" | "execute"; recursive: boolean }[] | undefined;
  };
  reason?: string | undefined;
  command?: string | undefined;
  cwd?: string | undefined;
}

export type ApprovalRequest =
  | FileApprovalRequest
  | CommandApprovalRequest
  | ExternalToolApprovalRequest
  | BrowserAccessApprovalRequest
  | NetworkApprovalRequest
  | PermissionApprovalRequest;

export interface PluginRecord {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description: string;
  contentHash: string;
  enabled: boolean;
  status: "installed" | "removed";
  installedAt: number;
  updatedAt: number;
  compatibility?: PluginCompatibility;
  hookReview?: PluginHookReview;
  presentation?: PluginPresentation;
}

export interface PluginListResult {
  plugins: PluginRecord[];
}

export interface SkillDetail {
  qualifiedId: string;
  content: string;
  body: string;
  directory: string;
}

export interface SkillRemoval {
  qualifiedId: string;
  removed: boolean;
  cleanupPending: boolean;
}

export interface SkillMetadata {
  sourceKind: "system" | "user" | "plugin" | "project";
  enabled: boolean;
  available: boolean;
  schemaVersion: 1;
  qualifiedId: string;
  name: string;
  description: string;
  pluginId: string;
  pluginVersion: string;
  pluginHash: string;
  contentHash: string;
  icon?: string | null | undefined;
}

export interface SkillListResult {
  skills: SkillMetadata[];
}

/** A Session, or a draft's Project, whose project Skills the list adds. */
export interface SkillListScope {
  sessionId?: string;
  projectId?: string;
}

export interface McpServerRecord {
  remote?: import("./mcp-connections.js").RemoteMcpInfo;
  schemaVersion: 1;
  pluginId: string;
  pluginVersion: string;
  pluginHash: string;
  serverId: string;
  executable: string;
  cwd?: string | undefined;
  argv: string[];
  envNames: string[];
  permissionProfile: McpPermissionProfile;
  startupTimeoutSeconds: number;
  toolTimeoutSeconds: number;
  declaredEnabled: boolean;
  consented: boolean;
  available: boolean;
  errorCode?: string;
  updatedAt: number;
}

export interface McpCreateInput {
  serverId: string;
  executable: string;
  argv: string[];
  env: Record<string, string>;
  envNames: string[];
  cwd?: string | undefined;
  permissionProfile: "connector" | "workspace_read";
  startupTimeoutSeconds: number;
  toolTimeoutSeconds: number;
}

export type McpUpdateInput = McpCreateInput;

export interface McpServerRemoval {
  serverId: string;
  removed: true;
}

export interface McpListResult {
  servers: McpServerRecord[];
}

export interface ExtensionSnapshot {
  plugins: PluginRecord[];
  skills: SkillMetadata[];
  servers: McpServerRecord[];
  throughEventId: number;
}

export interface RunThinkingParams {
  sessionId: string;
  runId: string;
  /** Provider summary part id; the same id with longer text is an update. */
  summaryId: string;
  title: string;
  body?: string;
}

export type ApprovalReviewProgressStage =
  | "preparing"
  | "evaluating"
  | "retrying"
  | "deciding"
  | "finished";

export interface RunApprovalReviewProgressParams {
  sessionId: string;
  runId: string;
  itemId: string;
  stage: ApprovalReviewProgressStage;
  stepIndex: number;
  totalSteps: number;
  actionTitle: string;
  preview?: string;
  attempt?: number;
}

export type RuntimeNotification =
  | { method: "goal/updated"; params: import("./goals.generated.js").GoalChangedNotice }
  | { method: "team/updated"; params: import("./teams.generated.js").TeamChangedNotice }
  | { method: "backgroundTask/changed"; params: import("./background-tasks.generated.js").BackgroundTaskChangedNotice }
  | { method: "memory/changed"; params: import("./memory.generated.js").MemoryChangedNotice }
  | { method: "personal/changed"; params: import("./personal.generated.js").PersonalChanged }
  | { method: "personal/replyDelta"; params: import("./personal.generated.js").PersonalReplyDelta }
  | { method: "personal/reminder"; params: { text: string } }
  | { method: "personalization/changed"; params: Record<string, never> }
  | { method: "channel/updated"; params: { channel: "dingtalk" | "feishu" | "wecom" } }
  | { method: "context/compactionUpdated"; params: { sessionId: string; activity: ContextCompactionActivity } }
  | { method: "model/retryUpdated"; params: { sessionId: string; activity: ModelRetryActivity } }
  | { method: "automation/changed"; params: { id: string } }
  | { method: "browser/grantChanged"; params: { sessionId: string; active: boolean } }
  | { method: "sidebar/pinsChanged"; params: { eventId: number } }
  | { method: "run/queueChanged"; params: import("./queued-runs.js").QueuedRunChangeResponse }
  | { method: "workspace/changed"; params: { sessionId: string; paths: string[]; workspaceRoot?: string } }
  | { method: "project/updated"; params: { id: string } }
  | { method: "session/titleUpdated"; params: { sessionId: string; title: string } }
  | { method: "run/started"; params: { sessionId: string; run: Run } }
  | { method: "run/updated"; params: { sessionId: string; run: Run } }
  | { method: "run/completed"; params: { sessionId: string; run: Run } }
  /** Live-only provider reasoning summary: not an Event, never stored or replayed. */
  | { method: "run/thinking"; params: RunThinkingParams }
  /** Live-only auto-review step progress: not an Event, never stored or replayed. */
  | { method: "run/approvalReviewProgress"; params: RunApprovalReviewProgressParams }
  | {
      method: "context/compacted";
      params: {
        sessionId: string;
        runId: string;
        summaryId: string;
        sourceItemCount: number;
        phase: string;
      };
    }
  | { method: "item/updated"; params: { sessionId: string; runId: string; item: Item } }
  | { method: "item/started"; params: { sessionId: string; runId: string; item: Item } }
  | { method: "item/completed"; params: { sessionId: string; runId: string; item: Item } }
  | {
      method: "item/delta";
      params: { sessionId: string; runId: string; itemId: string; sequence: number; delta: string; offset?: number };
    }
  | {
      method: "approval/requested" | "approval/resolved" | "approval/canceled";
      params: {
        sessionId: string;
        runId: string;
        approvalId: string;
        status: "pending" | "approved" | "rejected" | "canceled" | "invalidated";
      };
    };

export type AppShortcut = typeof IPC.APP_NEW_TASK | typeof IPC.APP_OPEN_WORKSPACE;

export interface WorkspaceAssetChunk {
  workspaceVersion: string;
  data: string;
  version: string;
  mimeType: string;
  sizeBytes: number;
  nextOffset: number;
  complete: boolean;
}

export interface BrowserPageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  error?: string;
}
export interface BrowserStateEvent {
  sessionId: string;
  browserId: string;
  state: BrowserPageState;
}
export interface BrowserBounds { x: number; y: number; width: number; height: number }
export interface BrowserAnnotationElement { tag: string; text: string; x: number; y: number; width: number; height: number }
export interface BrowserAnnotation {
  elements: BrowserAnnotationElement[];
  url: string;
  title: string;
  selection: string;
  screenshot: string;
  capturedAt: number;
}
