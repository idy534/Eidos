import { isQoderConnectionState, isQoderModelSettings, type QoderConnectionRequest, type QoderConnectionState } from "../shared/qoder.js";
import { isProjectGitContext, isProjectRoot, isProjectWorkspace, type ProjectGitContextBinding, type ProjectUpdateRequest, type ProjectCreateFoldersRequest, type GitWorkspaceRequest, type GitWorkspaceContract } from "../shared/project-workspaces.js";
import {
  isRemoteConnectionTarget, isRemoteConnectionsResponse, isRemoteConnectionTestResponse,
  type RemoteConnectionAddRequest, type RemoteConnectionRequest,
  type RemoteConnectionsResponse, type RemoteConnectionTestResponse,
} from "../shared/remote-connections.js";
import { isShellEnvironmentResponse, type ShellEnvironmentReadRequest, type ShellEnvironmentRefreshRequest, type ShellEnvironmentSaveRequest, type ShellEnvironmentResponse } from "../shared/shell-environment.js";
import { isGuardrailsResponse, type GuardrailsReadRequest, type GuardrailsSaveRequest, type GuardrailsResponse } from "../shared/guardrails.js";
import { isPersonalizationResponse, type PersonalizationReadRequest, type PersonalizationSaveRequest, type PersonalizationResponse } from "../shared/personalization.js";
import { isHookActivity, isHookActivityPage, isHookSourceList, isPluginHookReview, isPluginCompatibility } from "../shared/hooks.js";
import type { HookActivityPage, HookConfigurationRequest, HookHistoryRequest, HookSourceList } from "../shared/hooks.js";
import { isPluginPresentation } from "../shared/plugins.js";
import { isTodoListSnapshot } from "../shared/todos.js";
import { isWebAccessSettings, type WebAccessSaveRequest, type WebAccessSettings, isWebSearchResponse, type WebSearchReadRequest, type WebSearchSaveRequest, type WebSearchResponse } from "../shared/web-search.js";
import { isSearchResponse, isFileFindResponse, type SearchRequest, type SearchResponse, type ReadAroundRequest, type FileFindRequest } from "../shared/search.js";
import { isCustomModelSettings, isCustomProviderResult } from "../shared/custom-models.js";
import type { CustomProviderRequest, CustomProviderResult } from "../shared/custom-models.js";
import { isChannelResponse, isChannelOrigin, type ChannelResponse, type ChannelSaveRequest, type ChannelReadRequest } from "../shared/channels.js";
import { isSessionForkResponse, isInheritedHistoryEntry, isSessionForkSource } from "../shared/session-fork.js";
import type { SessionForkRequest } from "../shared/session-fork.generated.js";
import { isMemoryRequest, isMemoryResponse, isMemoryChangedNotice, type MemoryMethods } from "../shared/memory.js";
import { isAgentCatalog, isAgentChanges, isCollaborationState } from "../shared/collaboration.js";
import { isRunTermination } from "../shared/run-termination.js";
import type { AgentCatalogResponse, AgentChanges, AgentChangesRequest, AgentMessageFromUserRequest, CollaborationState } from "../shared/collaboration.generated.js";
import type { AgentDefinitionDocument, AgentDefinitionSaveRequest, AgentDefinitionRemoveRequest } from "../shared/collaboration.generated.js";
import { isAgentDefinitionDocument } from "../shared/agent-definitions.js";
import { isPlanningReadResponse, isUserInputRequest, isPlanResponse } from "../shared/planning.js";
import { isSidebarPinsResponse } from "../shared/sidebar.js";
import { isAutomationResponse, isAutomationOrigin, type AutomationExecuteRequest, type AutomationHistoryRequest, type AutomationRunNowRequest, type AutomationResponse } from "../shared/automation.js";
import { isGoalView, isGoalChangedNotice, isGoalRunOrigin, type GoalRequest, type GoalView } from "../shared/goals.js";
import { isPersonalChanged, isPersonalRequest, isPersonalResponse, isPersonalReplyDelta, type PersonalMethods } from "../shared/personal.js";
import { isTeamChangedNotice, isTeamRequest, isTeamResponse, isTeamRunOrigin, type TeamMethods } from "../shared/teams.js";
import {
  isBackgroundTaskChangedNotice, isBackgroundTaskList, isBackgroundTaskPromoteResult, isBackgroundTaskSummary,
  type BackgroundTaskList, type BackgroundTaskPromoteResult, type BackgroundTaskSummary,
} from "../shared/background-tasks.js";
import { isQueuedRunChangeResponse, isQueuedRunListResponse } from "../shared/queued-runs.js";
import type { QueuedRunChangeResponse, QueuedRunDeleteRequest, QueuedRunSteerRequest, QueuedRunUpdateRequest, QueuedRunListRequest, QueuedRunListResponse } from "../shared/queued-runs.js";
import type { SidebarPinsResponse, SidebarSetPinnedRequest } from "../shared/sidebar.js";
import type { RunPlanningOptions, PlanningReadResponse, AnswerInputRequest, UserInputRequest, PlanDocument, PlanEditRequest } from "../shared/planning.generated.js";
import { isInputReference, isInputDraft, isInputPreview, isInputAssetChunk, type InputDraft, type InputPrepareRequest, type InputPreview, type InputReference, type InputAssetChunk } from "../shared/input-context.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import readline from "node:readline";


import { isMcpToolsResponse, type McpToolsRequest, type McpToolsResponse } from "../shared/mcp-details.js";
import {
  isBrowserClearResponse, isBrowserCloseResponse, isBrowserGrantRevokeResponse, isBrowserOpenResponse, isBrowserStatus,
  isBrowserTargetResponse, isBrowserExtensionTokenResponse,
  type BrowserClearResponse, type BrowserCloseResponse, type BrowserGrantRevokeRequest, type BrowserGrantRevokeResponse,
  type BrowserOpenResponse, type BrowserStatus, type BrowserStatusRequest, type BrowserTargetRequest,
  type BrowserTargetResponse, type BrowserExtensionTokenRequest, type BrowserExtensionTokenResponse,
} from "../shared/browser.js";
import { isBuiltinPluginsResponse, isMcpConnectionState, isRemoteMcpInfo, type BuiltinPluginRequest, type BuiltinPluginsResponse, type McpConnectionRequest, type McpConnectionState } from "../shared/mcp-connections.js";
import { t } from "../shared/i18n/index.js";
import type { Language } from "../shared/i18n/language.js";

const MAX_MESSAGE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const WINDOWS_INITIALIZE_TIMEOUT_MS = 60_000;
// Windows Chrome may take 45 s to answer CDP and its Job Object stop waits for
// the whole tree. These methods wait for that work, or for the host lock it holds.
const WINDOWS_BROWSER_HOST_TIMEOUT_MS = 90_000;
const WINDOWS_BROWSER_HOST_METHODS = new Set(["browser/open", "browser/status", "browser/close", "browser/clearProfile"]);
const RUNTIME_BUSINESS_CODES = new Set([
  "GOAL_NOT_FOUND", "GOAL_REVISION_CONFLICT", "GOAL_INVALID_STATE",
  "GOAL_SOURCE_NOT_ALLOWED", "GOAL_SESSION_BUSY",
  "TEAM_MEMBER_HAS_CHANGES", "TEAM_MEMBER_RUNNING", "TEAM_PROPOSAL_INACTIVE", "TEAM_NOT_ACTIVE",
  "TEAM_TASK_CONFLICT", "TEAM_WORKSPACE_UNAVAILABLE", "TEAM_INVALID_REQUEST",
  "AGENT_DEFINITION_INVALID",
  "AGENT_DEFINITION_EXISTS",
  "AGENT_DEFINITION_CONFLICT",
  "AGENT_DEFINITION_IO_ERROR",
  "AGENT_DEFINITION_BUSY",
  "AGENT_DEFINITION_WRITE_UNCERTAIN",
  "AGENT_MODEL_NOT_AVAILABLE",
  "AGENT_MODEL_PROVIDER_MISMATCH",
  "AGENT_MODEL_REASONING_INVALID",
  "AUTOMATION_SCHEDULE_NOT_SUPPORTED", "AUTOMATION_TIME_IN_PAST", "AUTOMATION_NOT_FOUND",
  "AUTOMATION_REVISION_CONFLICT", "AUTOMATION_TARGET_UNAVAILABLE", "AUTOMATION_MODEL_UNAVAILABLE",
  "AUTOMATION_SOURCE_NOT_ALLOWED", "AUTOMATION_OPERATION_CONFLICT", "AUTOMATION_VERIFICATION_REQUIRED",
  "AUTOMATION_CANCELED", "AUTOMATION_SESSION_BUSY",
  "AUTOMATION_CONFIRMATION_REQUIRED",
  "RUNTIME_NOT_INITIALIZED",
  "RUNTIME_DRAINING",
  "RUNTIME_RECONFIGURING",
  "RUNTIME_SHUTDOWN_TIMEOUT",
  "PROTOCOL_VERSION_UNSUPPORTED",
  "INVALID_PARAMS",
  "INVALID_CURSOR",
  "INVALID_EVENT_CURSOR",
  "RUN_ALREADY_ACTIVE",
  "QUEUED_RUN_ALREADY_STARTED",
  "QUEUED_RUN_INPUT_CONFLICT",
  "RESOURCE_NOT_FOUND",
  "SIDEBAR_PIN_LIMIT_REACHED",
  "SIDEBAR_PERSISTENCE_FAILED",
  "INVALID_STATE",
  "PERSONAL_WORKTREE_HAS_CHANGES", "PERSONAL_REPLY_OTHER_PROJECT", "PERSONAL_REPLY_OTHER_MODEL", "PERSONAL_REPLY_EXPIRED",
  "APPROVAL_NO_LONGER_PENDING",
  "WORKSPACE_BOUNDARY_VIOLATION",
  "SANDBOX_UNAVAILABLE",
  "STORAGE_HEALTH_ONLY",
  "OPERATION_ID_REUSED",
  "OPERATION_IN_PROGRESS",
  "PROJECT_CONFIGURATION_CONFLICT",
  "SHELL_ENVIRONMENT_CONFIG_CONFLICT",
  "REMOTE_CONNECTION_UNAVAILABLE", "REMOTE_CONNECTION_LIMIT",
  "SSH_FULL_ACCESS_CONFIRMATION_REQUIRED",
  "SSH_HOST_KEY_INVALID", "SSH_HOST_KEY_MISMATCH", "SSH_AUTHENTICATION_FAILED",
  "SSH_AGENT_UNAVAILABLE", "SSH_CONNECTION_FAILED", "SSH_CONNECTION_UNAVAILABLE",
  "SSH_DIRECTORY_UNAVAILABLE", "SSH_EXIT_MISSING", "SSH_DISCONNECTED", "SSH_EXEC_UNCONFIRMED",
  "SSH_TIMEOUT", "SSH_CANCELED",
  "GUARDRAIL_CONFIG_CONFLICT",
  "PERSONALIZATION_CONFLICT",
  "WEB_SEARCH_CONFIG_CONFLICT",
  "WEB_SEARCH_CREDENTIALS_UNAVAILABLE",
  "INTERNAL_ERROR",
  "SENSITIVE_CONTENT_REJECTED",
  "SENSITIVE_SCAN_FAILED",
  "INVALID_SESSION_TITLE",
  "SESSION_HAS_ACTIVE_RUN",
  "SESSION_NOT_FOUND",
  "SESSION_ACTIVE",
  "CHECKPOINT_NOT_FOUND",
  "CHECKPOINT_SNAPSHOT_UNAVAILABLE",
  "CHECKPOINT_REWIND_FAILED",
  "PROJECT_HAS_SESSIONS",
  "PROJECT_WORKTREE_RECOVERY_REQUIRED",
  "PROJECT_PERSISTENCE_FAILED",
  "PROJECT_WORKSPACE_INVALID",
  "HANDOFF_NOT_SUPPORTED",
  "HANDOFF_SOURCE_CHANGED",
  "HANDOFF_TARGET_CHANGED",
  "HANDOFF_LOCAL_CONFLICT",
  "HANDOFF_GIT_CONFLICT",
  "WORKTREE_RESTORE_REQUIRED",
  "REPOSITORY_NOT_FOUND",
  "NOT_A_GIT_REPOSITORY",
  "WORKTREE_REQUIRES_GIT",
  "BASE_REF_NOT_FOUND",
  "GIT_COMMAND_TIMEOUT",
  "GIT_COMPARE_REF_INVALID",
  "WORKTREE_CREATE_FAILED",
  "WORKTREE_PERSISTENCE_FAILED",
  "WORKTREE_RECOVERY_REQUIRED",
  "LOCAL_CHANGES_BASE_MISMATCH",
  "WORKTREE_SOURCE_CHANGED",
  "WORKTREE_LOCAL_CHANGES_CONFLICT",
  "WORKTREE_INCLUDE_INVALID",
  "WORKTREE_INCLUDE_FAILED",
  "WORKTREE_REQUIRED",
  "WORKTREE_ALREADY_ATTACHED",
  "BRANCH_ALREADY_EXISTS",
  "WORKTREE_BRANCH_IN_USE",
  "BRANCH_INVALID",
  "WORKTREE_BRANCH_CREATE_FAILED",
  "WORKTREE_BRANCH_STATE_CHANGED",
  "LOCAL_REQUIRED",
  "GIT_BRANCH_NOT_FOUND",
  "GIT_BRANCH_SWITCH_FAILED",
  "GIT_BRANCH_CREATE_FAILED",
  "WORKTREE_NOT_FOUND",
  "WORKTREE_INVALID",
  "WORKSPACE_IDENTITY_UNAVAILABLE",
  "WORKSPACE_BOUNDARY_VIOLATION",
  "WORKSPACE_SENSITIVE_PATH",
  "WORKSPACE_UNAVAILABLE",
  "WORKSPACE_IDENTITY_CHANGED",
  "WORKSPACE_READ_TIMEOUT",
  "WORKSPACE_FILE_TOO_LARGE",
  "WORKSPACE_FILE_CHANGED",
  "WORKSPACE_PREVIEW_UNSUPPORTED",
  "WORKSPACE_FILE_NOT_FOUND",
  "WORKSPACE_SENSITIVE_CONTENT",
  "ASYNC_OPERATION_CANCELED",
  "ASYNC_OPERATION_INTERRUPTED",
  "GIT_WORKTREE_NOT_MANAGED",
  "GIT_OBSERVATION_UNAVAILABLE",
  "GIT_WORKTREE_NOT_FOUND",
  "GIT_WORKTREE_MISSING",
  "GIT_WORKTREE_INVALID",
  "GIT_REVIEW_FAILED",
  "GIT_NOT_REPOSITORY",
  "GIT_BRANCH_REQUIRED",
  "GIT_WORKFLOW_BUSY",
  "GIT_INVALID_PATH",
  "GIT_DISCARD_REQUIRES_UNSTAGED",
  "GIT_NOTHING_STAGED",
  "GIT_IDENTITY_UNAVAILABLE",
  "GIT_CONFLICT",
  "GIT_COMMAND_FAILED",
  "GIT_REMOTE_REQUIRED",
  "GIT_OPERATION_IN_PROGRESS",
  "GIT_MERGE_NOT_IN_PROGRESS",
  "GIT_MERGE_TARGET_INVALID",
  "GIT_REBASE_NOT_IN_PROGRESS",
  "GIT_REBASE_TARGET_INVALID",
  "GIT_REMOTE_NOT_FOUND",
  "GIT_UPSTREAM_NOT_FOUND",
  "GIT_REMOTE_UNSUPPORTED",
  "GIT_REMOTE_TIMEOUT",
  "GIT_REMOTE_CANCELED",
  "GIT_REMOTE_FAILED",
  "GIT_REMOTE_OUTCOME_UNCERTAIN",
  "GIT_WORKTREE_DIRTY",
  "GIT_REMOTE_BEHIND",
  "GIT_REMOTE_DIVERGED",
  "REVIEW_DIFF_CHANGED",
  "REVIEW_ANCHOR_INVALID",
  "REVIEW_COMMENT_ID_REUSED",
  "REVIEW_COMMENT_NOT_FOUND",
  "WORKSPACE_IDENTITY_CHANGED",
  "WORKTREE_DIRTY",
  "WORKTREE_DELETE_FAILED",
  "SESSION_PERSISTENCE_FAILED",
  "SESSION_FORK_FAILED",
  "SESSION_FORK_WORKTREE_FAILED",
  "SESSION_FORK_CANCELED",
  "SESSION_FORK_HISTORY_LIMIT",
  "MODEL_NOT_AVAILABLE",
  "RUN_CANCEL_TIMEOUT",
  "RUN_RECONCILIATION_REQUIRED",
  "EXTENSIONS_UNAVAILABLE",
  "PLUGIN_IMPORT_REJECTED",
  "PLUGIN_IMPORT_FAILED",
  "PLUGIN_UNAVAILABLE",
  "HOOK_CONFIGURATION_CHANGED",
  "PLUGIN_VERSION_CONFLICT",
  "PLUGIN_ID_CONFLICT",
  "SKILL_CATALOG_UNAVAILABLE",
  "SKILL_UNAVAILABLE",
  "SYSTEM_SKILL_PROTECTED",
  "MCP_SERVER_DISABLED",
  "MCP_DISCOVERY_FAILED",
  "MCP_SERVER_ID_CONFLICT",
  "MCP_CWD_INVALID",
  "MCP_CONFIG_INVALID",
  "MCP_REMOTE_REQUIRED",
  "MCP_NOT_AUTHORIZED",
  "MCP_TOKEN_REQUIRED",
  "MCP_AUTH_INVALID",
  "GITHUB_CLIENT_ID_REQUIRED",
  "BROWSER_EXTENSION_TOKEN_INVALID",
]);

import type {
  ApprovalDecision,
  ApprovalRequest,
  FileApprovalRequest,
  CommandApprovalRequest,
  ExternalToolApprovalRequest,
  NetworkApprovalRequest,
  EventListResult,
  Item,
  McpListResult,
  McpPermissionProfile,
  McpServerRecord,
  McpCreateInput,
  McpUpdateInput,
  McpServerRemoval,
  ModelId,
  ModelReasoningSelection,
  ApprovalMode,
  ModelListResult,
  ModelOption,
  ModelPresetsResult,
  ModelCreateInput,
  ModelUpdateInput,
  PluginListResult,
  PluginRecord,
  Run,
  ContextUsage,
  RuntimeEvent,
  RuntimeHealth,
  RuntimeNotification,
  ProjectGitContext,
  Project,
  ProjectListResult,
  DeleteProjectResult,
  DeclaredOutputSummary,
  CreateBranchResult,
  Session,
  SessionHandoffResult,
  SessionRestoreWorktreeResult,
  WorktreeSettings,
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
  SessionListResult,
  SessionSnapshot,
  ToolTextPage,
  ToolContentChunk,
  SkillListResult,
  SkillListScope,
  SkillDetail,
  SkillRemoval,
  SkillMetadata,
  ToolApprovalReview,
  ApprovalReviewProgressStage,
  RunApprovalReviewProgressParams,
  ToolCall,
  ToolProvenance,
  ExtensionSnapshot as ExtensionSnapshotResult,
  WorkspaceDirectoryListing,
  WorkspaceFileSearchResult,
  WorkspaceFilePreview,
  WorkspaceAssetChunk,
} from "../shared/index.js";

export interface InitializeResult {
  protocolVersion: number;
  runtimeVersion: string;
  capabilities: {
    runShell: boolean;
    modelConfigured: boolean;
  };
}

export type {
  ApprovalDecision,
  ApprovalRequest,
  FileApprovalRequest,
  CommandApprovalRequest,
  ExternalToolApprovalRequest,
  NetworkApprovalRequest,
  EventListResult,
  Item,
  McpListResult,
  McpServerRecord,
  ModelId,
  ModelListResult,
  ModelOption,
  ModelPresetsResult,
  ModelCreateInput,
  ModelUpdateInput,
  PluginListResult,
  PluginRecord,
  Run,
  ContextUsage,
  RuntimeEvent,
  RuntimeHealth,
  RuntimeNotification,
  Session,
  CreateBranchResult,
  SessionListResult,
  SessionSnapshot,
  SkillListResult,
  SkillMetadata,
  ToolApprovalReview,
  ApprovalReviewProgressStage,
  RunApprovalReviewProgressParams,
  ToolCall,
  ToolProvenance,
  ExtensionSnapshotResult,
};

interface RuntimeClientOptions {
  pythonExecutable: string;
  runtimeRoot: string;
  dataDirectory?: string;
  clientVersion?: string;
  /** Interface language the Runtime words its records in. */
  language?: Language;
  environment?: NodeJS.ProcessEnv;
  environmentPolicy?: RuntimeEnvironmentPolicy;
  onNotification?: (notification: RuntimeNotification) => void;
  onApprovalRequest?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  onStderr?: (line: string) => void;
}

export type RuntimeEnvironmentPolicy = "development" | "packaged";

export interface RuntimeEnvironmentOptions {
  runtimeRoot: string;
  baseEnvironment: NodeJS.ProcessEnv;
  overrides?: NodeJS.ProcessEnv | undefined;
  policy: RuntimeEnvironmentPolicy;
}

export function runtimeRequestTimeoutMs(method: string, platform: NodeJS.Platform = process.platform): number {
  if (platform !== "win32") {
    return REQUEST_TIMEOUT_MS;
  }
  // Windows startup also covers NTFS validation and first-launch Skill deployment.
  if (method === "initialize") {
    return WINDOWS_INITIALIZE_TIMEOUT_MS;
  }
  return WINDOWS_BROWSER_HOST_METHODS.has(method) ? WINDOWS_BROWSER_HOST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

// A package-manager script (`pnpm start`) adds its own variables. The Runtime
// never uses them, and model Shell commands inherit them, which points the
// model at the Eidos source checkout instead of the user's environment.
function withoutPackageScriptEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base };
  const packageJson = base.npm_package_json;
  const packageRoot = packageJson ? path.dirname(packageJson) : base.INIT_CWD;
  const fromPackageScript = Boolean(base.npm_lifecycle_event || base.npm_package_json);
  if (fromPackageScript) {
    // npm_config_* and NPM_CONFIG_* stay: they can carry the user's registry or proxy.
    for (const key of Object.keys(environment)) {
      if (
        /^npm_(?:lifecycle_|package_)/.test(key)
        || ["npm_execpath", "npm_node_execpath", "npm_command", "INIT_CWD", "PNPM_SCRIPT_SRC_DIR"].includes(key)
      ) {
        delete environment[key];
      }
    }
    delete environment.NODE_PATH;
    const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH");
    const value = pathKey ? environment[pathKey] : undefined;
    if (pathKey && value && packageRoot) {
      // Package scripts prepend node_modules/.bin of the package and each parent.
      const scriptBins: string[] = [];
      for (let directory = path.resolve(packageRoot); ; directory = path.dirname(directory)) {
        scriptBins.push(path.join(directory, "node_modules") + path.sep);
        if (path.dirname(directory) === directory) {
          break;
        }
      }
      environment[pathKey] = value
        .split(path.delimiter)
        .filter((entry) => !scriptBins.some((prefix) => (entry + path.sep).startsWith(prefix)))
        .join(path.delimiter);
    }
  }
  return environment;
}

export function buildRuntimeEnvironment(
  options: RuntimeEnvironmentOptions,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...withoutPackageScriptEnvironment(options.baseEnvironment),
    ...options.overrides,
  };
  if (process.platform === "win32") {
    for (const [key, value] of Object.entries(environment)) {
      const canonical = key.toUpperCase();
      if (key !== canonical) {
        delete environment[key];
        environment[canonical] ??= value;
      }
    }
    environment.PYTHONIOENCODING = "utf-8";
    environment.PYTHONUTF8 = "1";
  }
  if (options.policy === "packaged") {
    environment.PYTHONPATH = options.runtimeRoot;
    delete environment.PYTHONHOME;
    delete environment.EIDOS_PYTHON;
    environment.PYTHONNOUSERSITE = "1";
    environment.PYTHONDONTWRITEBYTECODE = "1";
    return environment;
  }

  environment.PYTHONPATH = [
    options.runtimeRoot,
    options.baseEnvironment.PYTHONPATH,
  ].filter((entry): entry is string => Boolean(entry)).join(path.delimiter);
  return environment;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  timedOut: boolean;
}

interface RpcError {
  code: number;
  message: string;
  data?: {
    code?: string;
    retryable?: boolean;
  };
}

export class RuntimeRequestError extends Error {
  readonly rpcCode: number;
  readonly businessCode: string | undefined;

  constructor(error: RpcError) {
    const businessCode = (RUNTIME_BUSINESS_CODES.has(error.data?.code ?? "") || /^(?:MEMORY_|DATA_BACKUP_)[A-Z_]{1,80}$/.test(error.data?.code ?? ""))
      ? error.data?.code
      : error.code === -32602 ? "INVALID_PARAMS" : "INTERNAL_ERROR";
    super(`EIDOS_RUNTIME_ERROR:${businessCode}`);
    this.name = "RuntimeRequestError";
    this.rpcCode = error.code;
    this.businessCode = businessCode;
  }
}

export class RuntimeShutdownError extends Error {
  constructor(message = "Runtime is shutting down") {
    super(message);
    this.name = "RuntimeShutdownError";
  }
}

// Main passes app.getVersion(); only tests and tools construct a client without it.
// A dev marker cannot be mistaken for a release the way a copied number can.
export const UNSPECIFIED_CLIENT_VERSION = "0.0.0-dev";

export function buildInitializeParams(clientVersion: string, language?: Language): {
  client: { name: string; version: string };
  protocolVersion: 1;
  language?: Language;
} {
  return {
    client: { name: "eidos-desktop", version: clientVersion || UNSPECIFIED_CLIENT_VERSION },
    protocolVersion: 1,
    ...(language ? { language } : {}),
  };
}

function isInterfaceLanguageResult(value: unknown): value is { language: Language } {
  return typeof value === "object" && value !== null && "language" in value
    && (value.language === "zh-CN" || value.language === "en");
}

export class RuntimeClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly exitPromise: Promise<number>;
  private readonly clientVersion: string;
  private readonly language: Language | undefined;
  private readonly onNotification: ((notification: RuntimeNotification) => void) | undefined;
  private readonly onApprovalRequest: ((request: ApprovalRequest) => Promise<ApprovalDecision>) | undefined;
  private stdoutBuffer = Buffer.alloc(0);
  private nextRequestId = 1;
  private closed = false;
  private shutdownRequested = false;

  constructor(options: RuntimeClientOptions) {
    this.clientVersion = options.clientVersion || UNSPECIFIED_CLIENT_VERSION;
    this.language = options.language;
    const environment = buildRuntimeEnvironment({
      runtimeRoot: options.runtimeRoot,
      baseEnvironment: process.env,
      overrides: options.environment,
      policy: options.environmentPolicy ?? "development",
    });
    if (options.dataDirectory) {
      environment.EIDOS_DATA_DIR = options.dataDirectory;
    }

    this.child = spawn(options.pythonExecutable, ["-u", "-m", "eidos_runtime"], {
      cwd: options.runtimeRoot,
      env: environment,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdoutChunk(chunk));
    this.child.stdin.on("error", (error) => {
      if (!this.shutdownRequested && !this.closed) {
        this.failAll(error);
      }
    });

    const stderr = readline.createInterface({ input: this.child.stderr });
    stderr.on("line", (line) => options.onStderr?.(line));
    this.onNotification = options.onNotification;
    this.onApprovalRequest = options.onApprovalRequest;

    this.exitPromise = new Promise((resolve) => {
      this.child.once("error", (error) => this.failAll(error));
      this.child.once("close", (code) => {
        this.closed = true;
        this.failAll(
          this.shutdownRequested
            ? new RuntimeShutdownError("Runtime process exited during shutdown")
            : new Error("Runtime process exited"),
        );
        resolve(code ?? 1);
      });
    });
  }

  setInterfaceLanguage(language: Language): Promise<{ language: Language }> {
    return this.validatedRequest("interfaceLanguage/set", { language }, isInterfaceLanguageResult);
  }

  initialize(): Promise<InitializeResult> {
    return this.validatedRequest(
      "initialize",
      buildInitializeParams(this.clientVersion, this.language),
      isInitializeResult,
    );
  }

  async createSession(
    workspaceRoot: string | null,
    options: {
      projectId?: string;
      workspaceNameHint?: string;
      remoteConnectionId?: string;
      executionMode?: "local" | "worktree";
      baseRef?: string;
      includeLocalChanges?: boolean;
      operationId?: string;
    } = {},
  ): Promise<Session> {
    const { operationId = randomUUID(), ...executionOptions } = options;
    return this.validatedRequest(
      "session/create", { workspaceRoot, operationId, ...executionOptions }, isSession,
    );
  }

  createSessionBranch(
    sessionId: string,
    branch: string,
    operationId = randomUUID(),
  ): Promise<CreateBranchResult> {
    return this.validatedRequest(
      "session/createBranch",
      { sessionId, branch, operationId },
      isCreateBranchResult,
    );
  }

  handoffSession(
    sessionId: string,
    target: "local" | "worktree",
    operationId = randomUUID(),
  ): Promise<SessionHandoffResult> {
    return this.validatedRequest(
      "session/handoff",
      { sessionId, target, operationId },
      isSessionHandoff,
    );
  }

  restoreSessionWorktree(
    sessionId: string,
    operationId = randomUUID(),
  ): Promise<SessionRestoreWorktreeResult> {
    return this.validatedRequest(
      "session/restoreWorktree",
      { sessionId, operationId },
      isSessionRestoreWorktree,
    );
  }

  readWorktreeSettings(): Promise<WorktreeSettings> {
    return this.validatedRequest("settings/read", {}, isWorktreeSettings);
  }

  updateWorktreeSettings(input: {
    automaticCleanup: boolean;
    managedWorktreeLimit: number;
  }): Promise<WorktreeSettings> {
    return this.validatedRequest("settings/update", input, isWorktreeSettings);
  }

  readProjectGitContext(target: string | ProjectGitContextBinding): Promise<ProjectGitContext> {
    return this.validatedRequest(
      "project/gitContext", typeof target === "string" ? { workspaceRoot: target } : { ...target }, isProjectGitContext,
    );
  }

  listProjects(): Promise<ProjectListResult> {
    return this.validatedRequest("project/list", {}, isProjectListResult);
  }

  listRemoteConnections(): Promise<RemoteConnectionsResponse> {
    return this.validatedRequest("remoteConnections/list", {}, isRemoteConnectionsResponse);
  }

  addRemoteConnection(request: RemoteConnectionAddRequest): Promise<RemoteConnectionsResponse> {
    return this.validatedRequest("remoteConnections/add", { ...request }, isRemoteConnectionsResponse);
  }

  removeRemoteConnection(request: RemoteConnectionRequest): Promise<RemoteConnectionsResponse> {
    return this.validatedRequest("remoteConnections/remove", { ...request }, isRemoteConnectionsResponse);
  }

  testRemoteConnection(request: RemoteConnectionRequest): Promise<RemoteConnectionTestResponse> {
    return this.validatedRequest("remoteConnections/test", { ...request }, isRemoteConnectionTestResponse);
  }

  readShellEnvironment(request: ShellEnvironmentReadRequest = {}): Promise<ShellEnvironmentResponse> {
    return this.validatedRequest("shellEnvironment/read", { ...request }, isShellEnvironmentResponse);
  }

  readGuardrails(request: GuardrailsReadRequest = {}): Promise<GuardrailsResponse> {
    return this.validatedRequest("guardrails/read", { ...request }, isGuardrailsResponse);
  }

  saveGuardrails(request: GuardrailsSaveRequest): Promise<GuardrailsResponse> {
    return this.validatedRequest("guardrails/save", { ...request }, isGuardrailsResponse);
  }

  readPersonalization(request: PersonalizationReadRequest = {}): Promise<PersonalizationResponse> {
    return this.validatedRequest("personalization/read", { ...request }, isPersonalizationResponse);
  }

  savePersonalization(request: PersonalizationSaveRequest): Promise<PersonalizationResponse> {
    return this.validatedRequest("personalization/save", { ...request }, isPersonalizationResponse);
  }

  saveShellEnvironment(request: ShellEnvironmentSaveRequest): Promise<ShellEnvironmentResponse> {
    return this.validatedRequest("shellEnvironment/save", { ...request }, isShellEnvironmentResponse);
  }

  refreshShellEnvironment(request: ShellEnvironmentRefreshRequest = {}): Promise<ShellEnvironmentResponse> {
    return this.validatedRequest("shellEnvironment/refresh", { ...request }, isShellEnvironmentResponse);
  }

  readWebAccess(): Promise<WebAccessSettings> {
    return this.validatedRequest("webAccess/read", {}, isWebAccessSettings);
  }

  saveWebAccess(request: WebAccessSaveRequest): Promise<WebAccessSettings> {
    return this.validatedRequest("webAccess/save", { ...request }, isWebAccessSettings);
  }

  readWebSearch(request: WebSearchReadRequest = {}): Promise<WebSearchResponse> {
    return this.validatedRequest("webSearch/read", { ...request }, isWebSearchResponse);
  }

  saveWebSearch(request: WebSearchSaveRequest): Promise<WebSearchResponse> {
    return this.validatedRequest("webSearch/save", { ...request }, isWebSearchResponse);
  }

  readChannel(request: ChannelReadRequest = {}): Promise<ChannelResponse> {
    return this.validatedRequest("channel/read", { ...request }, isChannelResponse);
  }

  saveChannel(request: ChannelSaveRequest): Promise<ChannelResponse> {
    return this.validatedRequest("channel/save", { ...request }, isChannelResponse);
  }

  automation(request: AutomationExecuteRequest): Promise<AutomationResponse> {
    return this.validatedRequest("schedule/execute", { ...request }, isAutomationResponse);
  }

  goal(request: GoalRequest): Promise<GoalView> {
    const method = request.action === "get" ? "goal/get" : request.action === "clear" ? "goal/clear" : "goal/update";
    return this.validatedRequest(method, { ...request }, isGoalView);
  }

  personal<K extends keyof PersonalMethods>(method: K, request: PersonalMethods[K]["request"]): Promise<PersonalMethods[K]["response"]> {
    if (!isPersonalRequest(method, request)) throw new Error(t("个人助理请求无效。"));
    return this.validatedRequest(method, Object.fromEntries(Object.entries(request)), (value): value is PersonalMethods[K]["response"] => isPersonalResponse(method, value));
  }
  team<K extends keyof TeamMethods>(method: K, request: TeamMethods[K]["request"]): Promise<TeamMethods[K]["response"]> {
    if (!isTeamRequest(method, request)) throw new Error(t("团队请求无效。"));
    return this.validatedRequest(method, Object.fromEntries(Object.entries(request)), (value): value is TeamMethods[K]["response"] => isTeamResponse(method, value));
  }

  automationHistory(request: AutomationHistoryRequest): Promise<AutomationResponse> {
    return this.validatedRequest("schedule/history", { ...request }, isAutomationResponse);
  }

  automationRunNow(request: AutomationRunNowRequest): Promise<AutomationResponse> {
    return this.validatedRequest("schedule/runNow", { ...request }, isAutomationResponse);
  }

  refreshAutomationSchedule(): Promise<AutomationResponse> {
    return this.validatedRequest("schedule/refresh", {}, isAutomationResponse);
  }

  listSidebarPins(): Promise<SidebarPinsResponse> {
    return this.validatedRequest("sidebar/listPins", {}, isSidebarPinsResponse);
  }

  setSidebarPinned(request: SidebarSetPinnedRequest): Promise<SidebarPinsResponse> {
    return this.validatedRequest("sidebar/setPinned", { ...request }, isSidebarPinsResponse);
  }

  createProject(
    name: string | undefined,
    workspaceRoot: string,
    operationId = randomUUID(),
  ): Promise<Project> {
    return this.validatedRequest(
      "project/create",
      { name, workspaceRoot, operationId },
      isProject,
    );
  }

  createProjectFolders(request: ProjectCreateFoldersRequest): Promise<Project> {
    return this.validatedRequest("project/createFolders", { ...request }, isProjectWorkspace);
  }

  repositoryGit(request: GitWorkspaceRequest): Promise<GitWorkspaceContract["response"]> {
    const validators = {
      "review/listComments": (value: unknown) => isRecord(value) && hasOnlyKeys(value, ["comments"]) && Array.isArray(value.comments) && value.comments.every(isReviewComment),
      "review/createComment": (value: unknown) => isRecord(value) && hasOnlyKeys(value, ["comment"]) && isReviewComment(value.comment),
      "review/deleteComment": (value: unknown) => isRecord(value) && hasOnlyKeys(value, ["commentId"]) && typeof value.commentId === "string",
      "session/gitStatus": isSessionGitStatus, "session/gitDiff": isSessionGitDiff,
      "session/gitStage": isSessionGitMutationResult, "session/gitUnstage": isSessionGitMutationResult,
      "session/gitDiscard": isSessionGitMutationResult, "session/gitStageHunk": isSessionGitMutationResult,
      "session/gitSuggestCommitMessage": isSessionGitSuggestCommitMessageResult,
      "session/gitCommit": isSessionGitCommitResult,
      "session/gitSwitchBranch": isSessionGitMutationResult, "session/gitCreateBranch": isSessionGitMutationResult,
      "session/gitRemoteStatus": isGitRemoteStatus, "session/gitFetch": isGitFetchResult,
      "session/gitPull": isGitPullResult, "session/gitPush": isGitPullResult,
      "session/gitMerge": isGitMergeResult, "session/gitMergeAbort": isGitMergeResult,
      "session/gitRebase": isGitMergeResult, "session/gitRebaseContinue": isGitMergeResult,
      "session/gitRebaseAbort": isGitMergeResult,
    };
    return this.validatedRequest(request.method, { ...request.parameters, rootId: request.rootId },
      (value): value is GitWorkspaceContract["response"] => validators[request.method](value));
  }

  readProject(projectId: string): Promise<Project> {
    return this.validatedRequest("project/read", { projectId }, isProjectWorkspace);
  }

  updateProject(request: ProjectUpdateRequest): Promise<Project> {
    return this.validatedRequest("project/update", { ...request }, isProjectWorkspace);
  }

  deleteProject(
    projectId: string,
    operationId = randomUUID(),
  ): Promise<DeleteProjectResult> {
    return this.validatedRequest(
      "project/delete", { projectId, operationId }, isDeletedProjectResult,
    );
  }

  listSessions(
    options: { limit?: number; cursor?: string } = {},
  ): Promise<SessionListResult> {
    return this.validatedRequest("session/list", options, isSessionListResult);
  }

  async readWorkspaceFileForFind(request: FileFindRequest): Promise<WorkspaceFilePreview> {
    const chunks: Buffer[] = [];
    let offset = 0;
    while (true) {
      const page = await this.validatedRequest("workspace/readFileForFind", { ...request, offset }, isFileFindResponse);
      const data = Buffer.from(page.data, "base64");
      if (page.version !== request.version || page.nextOffset !== offset + data.length || (!page.complete && page.nextOffset <= offset) || chunks.length >= 11) throw new Error("INVALID_RUNTIME_RESPONSE");
      chunks.push(data); offset = page.nextOffset;
      if (page.complete || offset >= 2 * 1024 * 1024) {
        const truncated = !page.complete;
        const content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks), { stream: truncated });
        return { path: page.path, kind: page.kind, sizeBytes: page.sizeBytes, version: page.version, truncated, content,
          ...(page.language ? { language: page.language } : {}) };
      }
    }
  }

  searchSessions(request: SearchRequest): Promise<SearchResponse> {
    return this.validatedRequest("search/sessions", { ...request }, isSearchResponse);
  }

  async readSessionAround(request: ReadAroundRequest): Promise<SessionSnapshot> {
    const snapshot = await this.validatedRequest("session/readAround", { ...request }, isSessionSnapshot);
    const history = snapshot.inheritedHistory ?? [];
    const inheritedRuns = [...new Map(history.map((entry) => [entry.run.id, { ...entry.run, inherited: true }])).values()];
    return { ...snapshot, runs: [...inheritedRuns, ...snapshot.runs], items: [...history.map((entry) => ({ ...entry.item, inherited: true })), ...snapshot.items] };
  }

  async readSession(
    sessionId: string,
    options: { itemLimit?: number; beforeItemId?: string } = {},
  ): Promise<SessionSnapshot> {
    const snapshot = await this.validatedRequest(
      "session/read",
      { sessionId, ...options },
      isSessionSnapshot,
    );
    const history = snapshot.inheritedHistory ?? [];
    const inheritedRuns = [...new Map(history.map((entry) => [entry.run.id, { ...entry.run, inherited: true }])).values()];
    return { ...snapshot, runs: [...inheritedRuns, ...snapshot.runs],
      items: [...history.map((entry) => ({ ...entry.item, inherited: true })), ...snapshot.items] };
  }

  async forkSession(request: SessionForkRequest): Promise<Session> {
    const result = await this.validatedRequest("session/fork", { ...request }, isSessionForkResponse);
    return result.session;
  }

  readToolText(sessionId: string, toolCallId: string, field: "diff" | "result" | "content", sha256: string, offset = 0): Promise<ToolTextPage> {
    return this.validatedRequest("toolCall/readText", { sessionId, toolCallId, field, sha256, offset },
      (value): value is ToolTextPage => isToolTextPage(value)
        && value.sha256 === sha256
        && value.nextOffset === offset + Array.from(value.content).length
        && (value.nextOffset > offset || value.nextOffset === value.totalCharacters));
  }

  listWorkspaceDirectory(
    sessionId: string,
    path: string,
    limit = 500,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceDirectoryListing> {
    return this.validatedRequest(
      "workspace/listDirectory",
      {
        sessionId,
        path,
        limit,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(projectId ? { projectId } : {}),
      },
      isWorkspaceDirectoryListing,
    );
  }

  findWorkspaceFiles(
    sessionId: string,
    query: string,
    limit = 100,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFileSearchResult> {
    return this.validatedRequest(
      "workspace/findFiles",
      {
        sessionId,
        query,
        limit,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(projectId ? { projectId } : {}),
      },
      isWorkspaceFileSearchResult,
    );
  }

  readWorkspaceFilePreview(
    sessionId: string,
    path: string,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceFilePreview> {
    return this.validatedRequest(
      "workspace/readFilePreview",
      {
        sessionId,
        path,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(projectId ? { projectId } : {}),
      },
      isWorkspaceFilePreview,
    );
  }

  readWorkspaceAsset(
    sessionId: string,
    path: string,
    executionRoot: string,
    offset = 0,
    version?: string,
    workspaceVersion?: string,
    workspaceRoot?: string,
    projectId?: string,
  ): Promise<WorkspaceAssetChunk> {
    return this.validatedRequest("workspace/readAsset", {
      sessionId,
      path,
      executionRoot,
      offset,
      ...(version ? { version } : {}),
      ...(workspaceVersion ? { workspaceVersion } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(projectId ? { projectId } : {}),
    }, isWorkspaceAssetChunk);
  }

  renameSession(
    sessionId: string, title: string, operationId = randomUUID(),
  ): Promise<Session> {
    return this.validatedRequest(
      "session/rename", { sessionId, title, operationId }, isSession,
    );
  }

  deleteSession(
    sessionId: string, operationId = randomUUID(),
  ): Promise<{ deletedSessionId: string }> {
    return this.validatedRequest(
      "session/delete", { sessionId, operationId }, isDeletedSessionResult,
    );
  }

  readSessionGitStatus(sessionId: string): Promise<SessionGitStatus> {
    return this.validatedRequest(
      "session/gitStatus", { sessionId }, isSessionGitStatus,
    );
  }

  readSessionGitDiff(
    sessionId: string,
    scope: GitDiffScope,
    path?: string,
    compareRef?: string,
  ): Promise<SessionGitDiff> {
    return this.validatedRequest(
      "session/gitDiff",
      {
        sessionId,
        scope,
        ...(path === undefined ? {} : { path }),
        ...(compareRef === undefined ? {} : { compareRef }),
      },
      isSessionGitDiff,
    );
  }

  switchSessionGitBranch(
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitSwitchBranch", { operationId, sessionId, branch }, isSessionGitMutationResult,
    );
  }

  createSessionGitBranch(
    sessionId: string,
    branch: string,
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitCreateBranch", { operationId, sessionId, branch }, isSessionGitMutationResult,
    );
  }

  stageSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitStage", { operationId, sessionId, paths }, isSessionGitMutationResult,
    );
  }

  unstageSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitUnstage", { operationId, sessionId, paths }, isSessionGitMutationResult,
    );
  }

  discardSessionGit(
    sessionId: string,
    paths: string[],
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitDiscard", { operationId, sessionId, paths }, isSessionGitMutationResult,
    );
  }

  stageSessionGitHunk(
    sessionId: string,
    patch: string,
    reverse: boolean,
    operationId: string,
  ): Promise<SessionGitMutationResult> {
    return this.validatedRequest(
      "session/gitStageHunk", { operationId, sessionId, patch, reverse }, isSessionGitMutationResult,
    );
  }

  suggestSessionGitCommitMessage(
    sessionId: string,
    includeUnstaged = true,
    modelId?: string,
  ): Promise<SessionGitSuggestCommitMessageResult> {
    return this.validatedRequest(
      "session/gitSuggestCommitMessage",
      { sessionId, includeUnstaged, ...(modelId ? { modelId } : {}) },
      isSessionGitSuggestCommitMessageResult,
    );
  }

  listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]> {
    return this.validatedRequest(
      "checkpoint/list",
      { sessionId },
      (value): value is { checkpoints: SessionCheckpoint[] } => (
        isRecord(value)
        && hasOnlyKeys(value, ["checkpoints"])
        && Array.isArray(value.checkpoints)
        && value.checkpoints.every(isSessionCheckpoint)
      ),
    ).then((result) => result.checkpoints);
  }

  rewindCheckpoint(
    sessionId: string,
    checkpointId: string,
    operationId?: string,
  ): Promise<CheckpointRewindResult> {
    return this.validatedRequest(
      "checkpoint/rewind",
      { sessionId, checkpointId, ...(operationId === undefined ? {} : { operationId }) },
      isCheckpointRewindResult,
    );
  }

  commitSessionGit(
    sessionId: string,
    message: string,
    operationId: string,
  ): Promise<SessionGitCommitResult> {
    return this.validatedRequest(
      "session/gitCommit", { operationId, sessionId, message }, isSessionGitCommitResult,
    );
  }

  listReviewComments(
    sessionId: string,
    path?: string,
    scope?: GitDiffScope,
  ): Promise<ReviewComment[]> {
    return this.validatedRequest(
      "review/listComments",
      { sessionId, ...(path === undefined ? {} : { path, scope }) },
      (value): value is { comments: ReviewComment[] } => (
        isRecord(value)
        && hasOnlyKeys(value, ["comments"])
        && Array.isArray(value.comments)
        && value.comments.every(isReviewComment)
      ),
    ).then((result) => result.comments);
  }

  createReviewComment(
    sessionId: string,
    input: ReviewCommentCreateInput,
    operationId: string,
  ): Promise<ReviewComment> {
    return this.validatedRequest(
      "review/createComment",
      { operationId, sessionId, ...input },
      (value): value is { comment: ReviewComment } => (
        isRecord(value)
        && hasOnlyKeys(value, ["comment"])
        && isReviewComment(value.comment)
      ),
    ).then((result) => result.comment);
  }

  deleteReviewComment(
    sessionId: string,
    commentId: string,
    operationId: string,
  ): Promise<string> {
    return this.validatedRequest(
      "review/deleteComment",
      { operationId, sessionId, commentId },
      (value): value is { commentId: string } => (
        isRecord(value)
        && hasOnlyKeys(value, ["commentId"])
        && typeof value.commentId === "string"
      ),
    ).then((result) => result.commentId);
  }

  readSessionGitRemoteStatus(sessionId: string): Promise<GitRemoteStatus> {
    return this.validatedRequest(
      "session/gitRemoteStatus", { sessionId }, isGitRemoteStatus,
    );
  }

  fetchSessionGit(
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitFetchResult> {
    return this.validatedRequest(
      "session/gitFetch",
      { operationId, sessionId, ...(remote === undefined ? {} : { remote }) },
      isGitFetchResult,
    );
  }

  pullSessionGit(
    sessionId: string,
    operationId: string,
  ): Promise<GitPullResult> {
    return this.validatedRequest(
      "session/gitPull", { operationId, sessionId }, isGitPullResult,
    );
  }

  pushSessionGit(
    sessionId: string,
    operationId: string,
    remote?: string,
  ): Promise<GitPushResult> {
    return this.validatedRequest(
      "session/gitPush",
      { operationId, sessionId, ...(remote === undefined ? {} : { remote }) },
      isGitPullResult,
    );
  }

  mergeSessionGit(
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitMergeResult> {
    return this.validatedRequest(
      "session/gitMerge",
      { operationId, sessionId, target },
      isGitMergeResult,
    );
  }

  abortSessionGitMerge(
    sessionId: string,
    operationId: string,
  ): Promise<GitMergeResult> {
    return this.validatedRequest(
      "session/gitMergeAbort",
      { operationId, sessionId },
      isGitMergeResult,
    );
  }

  rebaseSessionGit(
    sessionId: string,
    target: string,
    operationId: string,
  ): Promise<GitRebaseResult> {
    return this.validatedRequest(
      "session/gitRebase",
      { operationId, sessionId, target },
      isGitMergeResult,
    );
  }

  continueSessionGitRebase(
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult> {
    return this.validatedRequest(
      "session/gitRebaseContinue",
      { operationId, sessionId },
      isGitMergeResult,
    );
  }

  abortSessionGitRebase(
    sessionId: string,
    operationId: string,
  ): Promise<GitRebaseResult> {
    return this.validatedRequest(
      "session/gitRebaseAbort",
      { operationId, sessionId },
      isGitMergeResult,
    );
  }

  listEvents(sessionId: string, afterEventId: number, limit = 200): Promise<EventListResult> {
    return this.validatedRequest(
      "event/list", { sessionId, afterEventId, limit }, isEventListResult,
    );
  }

  health(): Promise<RuntimeHealth> {
    return this.validatedRequest("runtime/health", {}, isRuntimeHealth);
  }

  async prepareInput(request: InputPrepareRequest): Promise<InputReference> {
    const value = await this.validatedRequest("input/prepare", { ...request }, (v): v is { reference: InputReference } =>
      isRecord(v) && Object.keys(v).length === 1 && isInputReference(v.reference));
    return value.reference;
  }
  readInput(id: string): Promise<InputPreview> {
    return this.validatedRequest("input/read", { id }, isInputPreview);
  }
  readToolContent(sessionId: string, toolCallId: string, index: number, offset = 0, sha256?: string): Promise<ToolContentChunk> {
    return this.validatedRequest(
      "toolCall/readContent",
      { sessionId, toolCallId, index, offset, ...(sha256 ? { sha256 } : {}) },
      (value): value is ToolContentChunk => isToolContentChunk(value) && (!sha256 || value.sha256 === sha256)
        && value.nextOffset >= offset && value.nextOffset <= value.sizeBytes
        && (value.nextOffset > offset || value.complete),
    );
  }

  readInputAsset(id: string, offset = 0): Promise<InputAssetChunk> {
    return this.validatedRequest("input/readAsset", { id, offset }, isInputAssetChunk);
  }
  readInputDraft(key: string): Promise<InputDraft> {
    return this.validatedRequest("input/draftRead", { key }, isInputDraft);
  }
  writeInputDraft(key: string, draft: InputDraft): Promise<InputDraft> {
    return this.validatedRequest("input/draftWrite", { key, text: draft.text, references: draft.references.map((value) => value.id) }, isInputDraft);
  }

  listAgentTypes(): Promise<AgentCatalogResponse> {
    return this.validatedRequest("agent/catalog", {}, isAgentCatalog);
  }
  readAgentDefinition(source: string): Promise<AgentDefinitionDocument> {
    return this.validatedRequest("agent/definitionRead", { source }, isAgentDefinitionDocument);
  }
  saveAgentDefinition(request: AgentDefinitionSaveRequest): Promise<AgentDefinitionDocument> {
    return this.validatedRequest("agent/definitionSave", { ...request }, isAgentDefinitionDocument);
  }
  removeAgentDefinition(request: AgentDefinitionRemoveRequest): Promise<AgentCatalogResponse> {
    return this.validatedRequest("agent/definitionRemove", { ...request }, isAgentCatalog);
  }
  readAgents(sessionId: string): Promise<CollaborationState> {
    return this.validatedRequest("agent/read", { sessionId }, isCollaborationState);
  }
  stopAgent(parentRunId: string, agentId: string): Promise<CollaborationState> {
    return this.validatedRequest("agent/stop", { parentRunId, agentId }, isCollaborationState);
  }
  readBackgroundTasks(sessionId: string, cursor?: string): Promise<BackgroundTaskList> {
    return this.validatedRequest("backgroundTask/list", cursor === undefined ? { sessionId } : { sessionId, cursor }, isBackgroundTaskList);
  }
  stopBackgroundTask(runId: string, toolCallId: string): Promise<BackgroundTaskSummary> {
    return this.validatedRequest("backgroundTask/stop", { runId, toolCallId }, isBackgroundTaskSummary);
  }
  moveShellToBackground(runId: string, toolCallId: string): Promise<BackgroundTaskPromoteResult> {
    return this.validatedRequest("backgroundTask/promote", { runId, toolCallId }, isBackgroundTaskPromoteResult);
  }
  messageAgent(request: AgentMessageFromUserRequest): Promise<CollaborationState> {
    return this.validatedRequest("agent/message", { ...request }, isCollaborationState);
  }
  readAgentChanges(request: AgentChangesRequest): Promise<AgentChanges> {
    return this.validatedRequest("agent/changes", { ...request }, isAgentChanges);
  }
  discardAgentWorkspace(parentRunId: string, agentId: string): Promise<CollaborationState> {
    return this.validatedRequest("agent/discardWorkspace", { parentRunId, agentId }, isCollaborationState);
  }
  readPlanning(sessionId: string): Promise<PlanningReadResponse> {
    return this.validatedRequest("planning/read", { sessionId }, isPlanningReadResponse);
  }
  async answerUserInput(request: AnswerInputRequest): Promise<UserInputRequest> {
    const result = await this.validatedRequest("planning/answer", { ...request }, (v): v is { request: UserInputRequest } =>
      isRecord(v) && hasOnlyKeys(v, ["request"]) && isUserInputRequest(v.request));
    return result.request;
  }
  async readPlan(planId: string, reloadFile = false): Promise<PlanDocument> {
    const result = await this.validatedRequest("plan/read", { planId, reloadFile }, isPlanResponse);
    return result.plan;
  }
  async editPlan(request: PlanEditRequest): Promise<PlanDocument> {
    const result = await this.validatedRequest("plan/edit", { ...request }, isPlanResponse);
    return result.plan;
  }

  startRun(
    sessionId: string,
    userInput: string,
    modelId: ModelId,
    operationId = randomUUID(),
    reasoningSelection?: ModelReasoningSelection,
    approvalMode?: ApprovalMode,
    fullAccessConfirmation?: "full-access-v1",
    references?: string[],
    planning?: RunPlanningOptions,
    remoteFullAccessConnectionId?: string,
  ): Promise<Run> {
    return this.validatedRequest(
      "run/start",
      {
        ...planning,
        sessionId,
        userInput,
        modelId,
        operationId,
        ...(references?.length ? { references } : {}),
        ...(reasoningSelection !== undefined ? { reasoningSelection } : {}),
        ...(approvalMode !== undefined ? { approvalMode } : {}),
        ...(fullAccessConfirmation !== undefined ? { fullAccessConfirmation } : {}),
        ...(remoteFullAccessConnectionId !== undefined ? { remoteFullAccessConnectionId } : {}),
      },
      isRun,
    );
  }

  async resumeRun(runId: string, operationId: string = randomUUID()): Promise<Run> {
    const result = await this.validatedRequest("run/resume", { runId, operationId },
      (value): value is { run: Run } => isRecord(value) && isRun(value.run));
    return result.run;
  }

  cancelRun(runId: string, operationId = randomUUID()): Promise<Run> {
    return this.validatedRequest("run/cancel", { runId, operationId }, isRun);
  }

  updateQueuedRun(request: QueuedRunUpdateRequest): Promise<QueuedRunChangeResponse> {
    return this.validatedRequest("run/updateQueued", { ...request, operationId: request.operationId ?? randomUUID() }, isQueuedRunChangeResponse);
  }
  listQueuedRuns(request: QueuedRunListRequest): Promise<QueuedRunListResponse> {
    return this.validatedRequest("run/listQueued", { ...request }, isQueuedRunListResponse);
  }

  steerQueuedRun(request: QueuedRunSteerRequest): Promise<QueuedRunChangeResponse> {
    return this.validatedRequest("run/steerQueued", { ...request, operationId: request.operationId ?? randomUUID() }, isQueuedRunChangeResponse);
  }

  deleteQueuedRun(request: QueuedRunDeleteRequest): Promise<QueuedRunChangeResponse> {
    return this.validatedRequest("run/deleteQueued", { ...request, operationId: request.operationId ?? randomUUID() }, isQueuedRunChangeResponse);
  }

  async readContextUsage(runId: string): Promise<ContextUsage | null> {
    const result = await this.validatedRequest(
      "context/usage",
      { runId },
      isContextUsageResult,
    );
    const usage = result.contextUsage;
    return usage
      ? {
          activeTokens: usage.activeTokens,
          windowTokens: usage.contextWindowTokens,
          percentUsed: usage.percentUsed,
          source: usage.source,
          ...(usage.updatedAt !== undefined ? { updatedAt: usage.updatedAt } : {}),
        }
      : null;
  }

  readContextDetails(runId: string): Promise<ContextDetails> {
    return this.validatedRequest("context/details", { runId }, isContextDetails);
  }

  requestContextCompaction(runId: string): Promise<ContextCompactionRecord> {
    return this.validatedRequest("context/compact", { runId }, isContextCompactionRecord);
  }

  qoderConnection(input: QoderConnectionRequest): Promise<QoderConnectionState> {
    return this.validatedRequest("model/qoder", { ...input }, isQoderConnectionState);
  }

  discoverCustomModels(input: CustomProviderRequest): Promise<CustomProviderResult> {
    return this.validatedRequest("model/discoverCustom", { ...input }, isCustomProviderResult);
  }

  listModelPresets(): Promise<ModelPresetsResult> {
    return this.validatedRequest("model/presets", {}, isModelPresetsResult);
  }

  listModels(): Promise<ModelListResult> {
    return this.validatedRequest("model/list", {}, isModelListResult);
  }

  createModel(input: ModelCreateInput): Promise<ModelOption> {
    return this.validatedRequest("model/create", { ...input }, isModelOption);
  }

  updateModel(input: ModelUpdateInput): Promise<ModelOption> {
    return this.validatedRequest("model/update", { ...input }, isModelOption);
  }

  deleteModel(id: ModelId): Promise<void> {
    return this.validatedRequest(
      "model/delete",
      { id },
      (value): value is { deletedModelId: string } => (
        isRecord(value)
        && hasOnlyKeys(value, ["deletedModelId"])
        && value.deletedModelId === id
      ),
    ).then(() => undefined);
  }

  reorderModels(modelIds: ModelId[]): Promise<ModelListResult> {
    return this.validatedRequest("model/reorder", { modelIds }, isModelListResult);
  }

  builtinPlugins(request: BuiltinPluginRequest): Promise<BuiltinPluginsResponse> {
    return this.validatedRequest("plugin/builtin", { ...request }, isBuiltinPluginsResponse);
  }

  mcpConnection(request: McpConnectionRequest): Promise<McpConnectionState> {
    return this.validatedRequest("mcp/connection", { ...request }, isMcpConnectionState);
  }

  listPlugins(): Promise<{ plugins: PluginRecord[] }> {
    return this.validatedRequest("plugin/list", {}, isPluginListResult);
  }

  hookConfiguration(request: HookConfigurationRequest): Promise<HookSourceList> {
    return this.validatedRequest("hook/configuration", { ...request }, isHookSourceList);
  }

  readHookHistory(request: HookHistoryRequest): Promise<HookActivityPage> {
    return this.validatedRequest("hook/history", { ...request }, isHookActivityPage);
  }

  importPlugin(sourcePath: string, operationId = randomUUID()): Promise<PluginRecord> {
    return this.validatedRequest(
      "plugin/import", { sourcePath, operationId }, isPluginRecord,
    );
  }

  setPluginEnabled(pluginId: string, enabled: boolean, operationId = randomUUID()): Promise<PluginRecord> {
    return this.validatedRequest(
      "plugin/setEnabled", { pluginId, enabled, operationId }, isPluginRecord,
    );
  }

  setPluginHookTrust(pluginId: string, contentHash: string, trusted: boolean, operationId = randomUUID()): Promise<PluginRecord> {
    return this.validatedRequest("plugin/setHookTrust", { pluginId, contentHash, trusted, operationId }, isPluginRecord);
  }

  activatePlugin(pluginId: string, contentHash: string, operationId = randomUUID()): Promise<PluginRecord> {
    return this.validatedRequest("plugin/activate", { pluginId, contentHash, operationId }, isPluginRecord);
  }

  removePlugin(pluginId: string, operationId = randomUUID()): Promise<PluginRecord> {
    return this.validatedRequest(
      "plugin/remove", { pluginId, operationId }, isPluginRecord,
    );
  }

  listSkills(scope: SkillListScope = {}): Promise<{ skills: SkillMetadata[] }> {
    return this.validatedRequest("skill/list", { ...scope }, isSkillListResult);
  }

  async getResourceStatus(): Promise<ResourceStatus> {
    const unavailable: ResourceStatus = { available: false, directory: "", packs: [] };
    if (this.shutdownRequested) return unavailable;
    try {
      const status = await this.validatedRequest("resource/status", {}, isResourceStatus);
      return this.shutdownRequested ? unavailable : status;
    } catch (error) {
      // A read already in flight can lose its reply when normal shutdown closes
      // stdio. Only explicit shutdown makes this expected; crashes still reject.
      if (this.shutdownRequested) return unavailable;
      throw error;
    }
  }

  retryResource(request: ResourceRetryRequest): Promise<ResourceRetryResponse> {
    if (this.shutdownRequested) return Promise.resolve({ accepted: false });
    return this.validatedRequest("resource/retry", { ...request }, isResourceRetryResponse);
  }

  cleanupResources(): Promise<ResourceCleanupResponse> {
    if (this.shutdownRequested) return Promise.resolve({ removedCount: 0, freedBytes: 0 });
    return this.validatedRequest("resource/cleanup", {}, isResourceCleanupResponse);
  }

  readSkillDetail(qualifiedId: string, scope: SkillListScope = {}): Promise<SkillDetail> {
    return this.validatedRequest("skill/detail", { qualifiedId, ...scope }, isSkillDetail);
  }

  setSkillEnabled(qualifiedId: string, enabled: boolean): Promise<SkillMetadata> {
    return this.validatedRequest("skill/setEnabled", { qualifiedId, enabled }, isSkillMetadata);
  }

  removeSkill(qualifiedId: string): Promise<SkillRemoval> {
    return this.validatedRequest("skill/remove", { qualifiedId }, isSkillRemoval);
  }

  listMcpServers(): Promise<{ servers: McpServerRecord[] }> {
    return this.validatedRequest("mcp/list", {}, isMcpServerListResult);
  }

  readMcpTools(request: McpToolsRequest): Promise<McpToolsResponse> {
    return this.validatedRequest("mcp/tools", { ...request }, isMcpToolsResponse);
  }

  readBrowserStatus(request: BrowserStatusRequest): Promise<BrowserStatus> {
    return this.validatedRequest("browser/status", { ...request }, isBrowserStatus);
  }

  revokeBrowserGrant(request: BrowserGrantRevokeRequest): Promise<BrowserGrantRevokeResponse> {
    return this.validatedRequest("browser/revokeGrant", { ...request }, isBrowserGrantRevokeResponse);
  }

  closeSharedBrowser(): Promise<BrowserCloseResponse> {
    return this.validatedRequest("browser/close", {}, isBrowserCloseResponse);
  }

  openSharedBrowser(): Promise<BrowserOpenResponse> {
    return this.validatedRequest("browser/open", {}, isBrowserOpenResponse);
  }

  clearSharedBrowserProfile(): Promise<BrowserClearResponse> {
    return this.validatedRequest("browser/clearProfile", {}, isBrowserClearResponse);
  }

  setBrowserTarget(request: BrowserTargetRequest): Promise<BrowserTargetResponse> {
    return this.validatedRequest("browser/setTarget", { ...request }, isBrowserTargetResponse);
  }

  /** Saves the Playwright Extension token; the token is never returned or logged. */
  setBrowserExtensionToken(request: BrowserExtensionTokenRequest): Promise<BrowserExtensionTokenResponse> {
    return this.validatedRequest("browser/setExtensionToken", { token: request.token }, isBrowserExtensionTokenResponse);
  }

  clearBrowserExtensionToken(): Promise<BrowserExtensionTokenResponse> {
    return this.validatedRequest("browser/clearExtensionToken", {}, isBrowserExtensionTokenResponse);
  }

  setMcpEnabled(
    pluginId: string, serverId: string, enabled: boolean,
    operationId = randomUUID(),
  ): Promise<McpServerRecord> {
    return this.validatedRequest(
      "mcp/setEnabled", { pluginId, serverId, enabled, consent: true, operationId },
      isMcpServerRecord,
    );
  }

  createMcpServer(
    input: McpCreateInput, operationId = randomUUID(),
  ): Promise<McpServerRecord> {
    return this.validatedRequest(
      "mcp/create", { ...input, operationId }, isMcpServerRecord,
    );
  }

  updateMcpServer(
    input: McpUpdateInput, operationId = randomUUID(),
  ): Promise<McpServerRecord> {
    return this.validatedRequest(
      "mcp/update", { ...input, operationId }, isMcpServerRecord,
    );
  }

  removeMcpServer(
    serverId: string, operationId = randomUUID(),
  ): Promise<McpServerRemoval> {
    return this.validatedRequest(
      "mcp/remove", { serverId, operationId }, isMcpServerRemoval,
    );
  }

  readExtensions(): Promise<ExtensionSnapshotResult> {
    return this.validatedRequest("extension/read", {}, isExtensionSnapshotResult);
  }

  readExtensionEvents(afterEventId: number, limit = 200): Promise<EventListResult> {
    return this.validatedRequest(
      "extension/readEvents", { afterEventId, limit }, isEventListResult,
    );
  }

  async shutdown(): Promise<void> {
    this.shutdownRequested = true;
    if (this.closed) {
      return;
    }
    await this.request("runtime/shutdown", {});
  }

  waitForExit(): Promise<number> {
    return this.exitPromise;
  }

  terminate(): void {
    if (!this.closed) {
      this.child.kill();
    }
  }

  private request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.shutdownRequested && method !== "runtime/shutdown") {
      return Promise.reject(new RuntimeShutdownError());
    }
    if (this.closed || this.child.stdin.destroyed) {
      return Promise.reject(new Error("Runtime process is not available"));
    }

    const id = `client-${this.nextRequestId++}`;
    const serialized = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (Buffer.byteLength(serialized, "utf8") > MAX_MESSAGE_BYTES) {
      return Promise.reject(new Error("Runtime request exceeds 1 MiB"));
    }

    return new Promise<T>((resolve, reject) => {
      const timeoutMs = runtimeRequestTimeoutMs(method);
      const timeout = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        // Keep a tombstone until the Runtime replies. A timed-out request may
        // still be executing because the stdio protocol has no cancellation
        // frame for ordinary requests.
        pending.timedOut = true;
        reject(new Error(`Runtime request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
        timedOut: false,
      });
      this.child.stdin.write(`${serialized}\n`, "utf8", (error) => {
        if (!error) {
          return;
        }
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timeout);
          this.pending.delete(id);
        }
        reject(error);
      });
    });
  }

  async memory<K extends keyof MemoryMethods>(method: K, request: MemoryMethods[K]["request"]): Promise<MemoryMethods[K]["response"]> {
    if (!isMemoryRequest(method, request)) throw new Error(t("记忆请求无效。"));
    return this.validatedRequest(method, Object.fromEntries(Object.entries(request)), (value): value is MemoryMethods[K]["response"] => isMemoryResponse(method, value));
  }

  private async validatedRequest<T>(
    method: string,
    params: Record<string, unknown>,
    validate: (value: unknown) => value is T,
  ): Promise<T> {
    const result = await this.request<unknown>(method, params);
    if (!validate(result)) {
      this.failProtocol(`Runtime returned an invalid result for ${method}`);
      throw new Error(`Runtime returned an invalid result for ${method}`);
    }
    return result;
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.closed) {
      return;
    }
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    let newline = this.stdoutBuffer.indexOf(0x0a);
    while (newline >= 0) {
      if (newline > MAX_MESSAGE_BYTES) {
        this.failProtocol("Runtime response exceeds 1 MiB");
        return;
      }
      let line = this.stdoutBuffer.subarray(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      this.handleLine(line.toString("utf8"));
      if (this.closed) {
        return;
      }
      newline = this.stdoutBuffer.indexOf(0x0a);
    }
    if (this.stdoutBuffer.length > MAX_MESSAGE_BYTES) {
      this.failProtocol("Runtime response exceeds 1 MiB");
    }
  }

  private handleLine(line: string): void {
    if (Buffer.byteLength(line, "utf8") > MAX_MESSAGE_BYTES) {
      this.failProtocol("Runtime response exceeds 1 MiB");
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.failProtocol("Runtime wrote invalid JSON to stdout");
      return;
    }

    if (isNotification(message)) {
      this.onNotification?.(message);
      return;
    }
    if (isServerRequest(message)) {
      const request = approvalRequestFrom(message);
      if (!request || !this.onApprovalRequest) {
        this.writeProtocolMessage({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
        return;
      }
      void this.onApprovalRequest(request).then((decision) => {
        this.writeProtocolMessage({ jsonrpc: "2.0", id: message.id, result: decision });
      }).catch(() => {
        this.writeProtocolMessage({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "Approval failed" },
        });
      });
      return;
    }
    if (!isResponse(message)) {
      this.failProtocol("Runtime wrote an invalid JSON-RPC message");
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) {
      this.failProtocol("Runtime returned an unknown response id");
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);

    if (pending.timedOut) {
      return;
    }

    if ("error" in message) {
      pending.reject(new RuntimeRequestError(message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private writeProtocolMessage(message: Record<string, unknown>): void {
    if (this.shutdownRequested || this.closed || this.child.stdin.destroyed) {
      return;
    }
    const serialized = JSON.stringify(message);
    if (Buffer.byteLength(serialized, "utf8") > MAX_MESSAGE_BYTES) {
      this.failProtocol("Runtime protocol response exceeds 1 MiB");
      return;
    }
    this.child.stdin.write(`${serialized}\n`, "utf8", () => undefined);
  }

  private failProtocol(message: string): void {
    this.closed = true;
    this.failAll(new Error(message));
    this.child.kill();
  }

  private failAll(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.pending.clear();
  }
}

function isResponse(
  value: unknown,
): value is
  | { jsonrpc: "2.0"; id: string; result: unknown }
  | { jsonrpc: "2.0"; id: string; error: RpcError } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.jsonrpc !== "2.0" || typeof candidate.id !== "string") {
    return false;
  }
  if (("result" in candidate) === ("error" in candidate)) {
    return false;
  }
  if ("result" in candidate) {
    return true;
  }
  const error = candidate.error;
  return (
    Boolean(error)
    && typeof error === "object"
    && typeof (error as Record<string, unknown>).code === "number"
    && typeof (error as Record<string, unknown>).message === "string"
  );
}

function isServerRequest(
  value: unknown,
): value is { jsonrpc: "2.0"; id: string; method: string; params: unknown } {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.jsonrpc === "2.0"
    && typeof value.id === "string"
    && value.id.startsWith("server-")
    && typeof value.method === "string"
    && "params" in value
    && hasOnlyKeys(value, ["jsonrpc", "id", "method", "params"])
  );
}

function isNotification(value: unknown): value is RuntimeNotification {
  if (
    !isRecord(value)
    || value.jsonrpc !== "2.0"
    || "id" in value
    || typeof value.method !== "string"
    || !isRecord(value.params)
    || !hasOnlyKeys(value, ["jsonrpc", "method", "params"])
  ) {
    return false;
  }
  const params = value.params;
  if (value.method === "goal/updated") return isGoalChangedNotice(params);
  if (value.method === "personal/changed") return isPersonalChanged(params);
  if (value.method === "personal/replyDelta") return isPersonalReplyDelta(params);
  if (value.method === "personal/reminder") {
    return isRecord(params) && hasOnlyKeys(params, ["text"]) && typeof params.text === "string";
  }
  if (value.method === "personalization/changed") return hasOnlyKeys(params, []);
  if (value.method === "team/updated") return isTeamChangedNotice(params);
  if (value.method === "backgroundTask/changed") return isBackgroundTaskChangedNotice(params);
  if (value.method === "memory/changed") {
    return isMemoryChangedNotice(params);
  }
  if (value.method === "channel/updated") {
    return hasOnlyKeys(params, ["channel"])
      && (params.channel === "dingtalk" || params.channel === "feishu" || params.channel === "wecom");
  }
  if (value.method === "automation/changed") {
    return typeof value.params.id === "string";
  }
  if (value.method === "browser/grantChanged") {
    return hasOnlyKeys(params, ["sessionId", "active"])
      && typeof params.sessionId === "string" && typeof params.active === "boolean";
  }
  if (value.method === "run/queueChanged") {
    return isQueuedRunChangeResponse(params);
  }
  if (value.method === "sidebar/pinsChanged") {
    return hasOnlyKeys(params, ["eventId"])
      && Number.isSafeInteger(params.eventId) && Number(params.eventId) > 0;
  }
  if (value.method === "workspace/changed") {
    return (
      hasOnlyKeys(params, ["sessionId", "paths", "workspaceRoot"])
      && typeof params.sessionId === "string"
      && (params.workspaceRoot === undefined || typeof params.workspaceRoot === "string")
      && isStringArray(params.paths)
    );
  }
  if (value.method === "project/updated") {
    return isRecord(value.params) && hasOnlyKeys(value.params, ["id"]) && typeof value.params.id === "string";
  }
  if (value.method === "session/titleUpdated") {
    return (
      hasOnlyKeys(params, ["sessionId", "title"])
      && typeof params.sessionId === "string"
      && typeof params.title === "string"
      && params.title.length > 0
    );
  }
  if (
    value.method === "run/started"
    || value.method === "run/updated"
    || value.method === "run/completed"
  ) {
    const run = params.run;
    const valid = (
      hasOnlyKeys(params, ["sessionId", "run"])
      && typeof params.sessionId === "string"
      && isRun(run)
      && params.sessionId === run.sessionId
    );
    if (!valid || !isRun(run)) {
      return false;
    }
    if (value.method === "run/started") {
      return run.status === "running";
    }
    if (value.method === "run/updated") {
      return ["queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing"].includes(run.status);
    }
    return ![
      "queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing",
    ].includes(run.status);
  }
  if (value.method === "context/compacted") {
    return (
      hasOnlyKeys(params, [
        "sessionId", "runId", "summaryId", "sourceItemCount", "phase",
      ])
      && typeof params.sessionId === "string"
      && typeof params.runId === "string"
      && typeof params.summaryId === "string"
      && isNonNegativeInteger(params.sourceItemCount)
      && typeof params.phase === "string"
      && params.phase.length > 0
    );
  }
  if (value.method === "context/compactionUpdated") {
    return hasOnlyKeys(params, ["sessionId", "activity"])
      && typeof params.sessionId === "string"
      && isContextCompactionActivity(params.activity);
  }
  if (value.method === "run/thinking") {
    return hasOnlyKeys(params, ["sessionId", "runId", "summaryId", "title", "body"])
      && typeof params.sessionId === "string"
      && typeof params.runId === "string"
      && typeof params.summaryId === "string" && params.summaryId.length > 0 && params.summaryId.length <= 256
      && typeof params.title === "string" && params.title.length > 0 && params.title.length <= 200
      && (params.body === undefined || (typeof params.body === "string" && params.body.length <= 2000));
  }
  if (value.method === "run/approvalReviewProgress") {
    return hasOnlyKeys(params, [
      "sessionId", "runId", "itemId", "stage", "stepIndex", "totalSteps", "actionTitle", "preview", "attempt",
    ])
      && typeof params.sessionId === "string" && params.sessionId.length > 0 && params.sessionId.length <= 256
      && typeof params.runId === "string" && params.runId.length > 0 && params.runId.length <= 256
      && typeof params.itemId === "string" && params.itemId.length > 0 && params.itemId.length <= 256
      && typeof params.stage === "string" && ["preparing", "evaluating", "retrying", "deciding", "finished"].includes(params.stage)
      && isPositiveInteger(params.totalSteps) && params.totalSteps <= 10
      && isPositiveInteger(params.stepIndex) && params.stepIndex <= params.totalSteps
      && typeof params.actionTitle === "string" && params.actionTitle.length >= 1 && params.actionTitle.length <= 120
      && (params.preview === undefined || (typeof params.preview === "string" && params.preview.length <= 300))
      && (params.attempt === undefined || (isPositiveInteger(params.attempt) && params.attempt <= 10));
  }
  if (value.method === "model/retryUpdated") {
    return hasOnlyKeys(params, ["sessionId", "activity"])
      && typeof params.sessionId === "string"
      && isModelRetryActivity(params.activity);
  }
  if (value.method === "item/started" || value.method === "item/completed" || value.method === "item/updated") {
    const item = params.item;
    const valid = (
      hasOnlyKeys(params, ["sessionId", "runId", "item"])
      && typeof params.sessionId === "string"
      && typeof params.runId === "string"
      && isItem(item)
      && params.sessionId === item.sessionId
      && params.runId === item.runId
    );
    if (!valid || !isItem(item)) {
      return false;
    }
    if (value.method === "item/updated") return true;
    return value.method === "item/started"
      ? item.status === "in_progress" && item.completedAt === undefined
      : item.status !== "in_progress" && item.completedAt !== undefined;
  }
  if (value.method === "item/delta") {
    return (
      hasOnlyKeys(params, ["sessionId", "runId", "itemId", "sequence", "delta", "offset"])
      && typeof params.sessionId === "string"
      && typeof params.runId === "string"
      && typeof params.itemId === "string"
      && isPositiveInteger(params.sequence)
      && (params.offset === undefined || isNonNegativeInteger(params.offset))
      && typeof params.delta === "string"
    );
  }
  if (
    value.method === "approval/requested"
    || value.method === "approval/resolved"
    || value.method === "approval/canceled"
  ) {
    const status = String(params.status);
    return (
      hasOnlyKeys(params, ["sessionId", "runId", "approvalId", "status"])
      && typeof params.sessionId === "string"
      && typeof params.runId === "string"
      && typeof params.approvalId === "string"
      && (
        (value.method === "approval/requested" && status === "pending")
        || (
          value.method === "approval/resolved"
          && ["approved", "rejected"].includes(status)
        )
        || (
          value.method === "approval/canceled"
          && ["canceled", "invalidated"].includes(status)
        )
      )
    );
  }
  return false;
}

function isInitializeResult(value: unknown): value is InitializeResult {
  if (!isRecord(value) || !hasOnlyKeys(value, ["protocolVersion", "runtimeVersion", "capabilities"])) {
    return false;
  }
  return (
    isNonNegativeInteger(value.protocolVersion)
    && typeof value.runtimeVersion === "string"
    && isRecord(value.capabilities)
    && hasOnlyKeys(value.capabilities, ["runShell", "modelConfigured"])
    && typeof value.capabilities.runShell === "boolean"
    && typeof value.capabilities.modelConfigured === "boolean"
  );
}

const VALID_INPUT_MODALITIES = new Set(["text", "image", "audio", "video"]);

function isModelInputModalities(value: unknown): boolean {
  return (
    value == null
    || (
      Array.isArray(value)
      && value.every((entry) => typeof entry === "string" && VALID_INPUT_MODALITIES.has(entry))
    )
  );
}

function isModelOption(value: unknown): value is ModelOption {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "id", "name", "vendor", "provider", "url", "supportsToolCall",
      "supportsImages", "supportsReasoning", "reasoning", "custom", "qoder",
      "modelId", "contextWindowTokens", "maxOutputTokens", "inputModalities", "apiKey",
    ])
    && (value.apiKey === undefined || typeof value.apiKey === "string")
    && (value.custom == null || isCustomModelSettings(value.custom))
    && (value.qoder == null || (isQoderModelSettings(value.qoder) && value.provider === "qoder" && value.custom == null))
    && (value.modelId == null || isModelId(value.modelId))
    && (value.contextWindowTokens == null || (Number.isSafeInteger(value.contextWindowTokens) && Number(value.contextWindowTokens) > 0))
    && (value.maxOutputTokens == null || (Number.isSafeInteger(value.maxOutputTokens) && Number(value.maxOutputTokens) > 0))
    && isModelInputModalities(value.inputModalities)
    && isModelId(value.id)
    && typeof value.name === "string"
    && typeof value.vendor === "string"
    && typeof value.provider === "string"
    && (value.provider === "qoder" ? value.url == null && value.qoder != null : typeof value.url === "string")
    && typeof value.supportsToolCall === "boolean"
    && typeof value.supportsImages === "boolean"
    && typeof value.supportsReasoning === "boolean"
    && (
      value.reasoning === undefined
      || value.reasoning === null
      || isModelReasoning(value.reasoning)
    )
  );
}

function isModelReasoning(value: unknown): boolean {
  const selections = isRecord(value) ? value.selections : undefined;
  const defaultSelection = isRecord(value) ? value.defaultSelection : undefined;
  const validSelections = ["none", "thinking", "low", "medium", "high", "xhigh", "max"];
  return isRecord(value)
    && hasOnlyKeys(value, ["defaultSelection", "selections"])
    && typeof defaultSelection === "string"
    && validSelections.includes(defaultSelection)
    && Array.isArray(selections)
    && selections.length > 0
    && selections.every((selection) => (
      typeof selection === "string" && validSelections.includes(selection)
    ))
    && selections.includes(defaultSelection)
    && new Set(selections).size === selections.length;
}

function isModelId(value: unknown): value is ModelId {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function isModelListResult(value: unknown): value is ModelListResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["models", "defaultModelId"])
    && (
      value.defaultModelId === undefined
      || value.defaultModelId === null
      || isModelId(value.defaultModelId)
    )
    && Array.isArray(value.models)
    && value.models.every(isModelOption)
  );
}

function isModelPresetsResult(value: unknown): value is ModelPresetsResult {
  return isRecord(value)
    && hasOnlyKeys(value, ["providers"])
    && Array.isArray(value.providers)
    && value.providers.every((provider) => (
      isRecord(provider)
      && hasOnlyKeys(provider, ["id", "name", "models"])
      && ["deepseek", "minimax", "kimi", "zhipu", "volcengine", "openai", "anthropic", "gemini"].includes(String(provider.id))
      && typeof provider.name === "string"
      && Array.isArray(provider.models)
      && provider.models.every((model) => (
        isRecord(model)
        && isModelOption({ ...model, vendor: provider.name, provider: provider.id })
      ))
    ));
}

function isRuntimeHealth(value: unknown): value is RuntimeHealth {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["state", "code"])
    && ["ready", "health_only"].includes(String(value.state))
    && (value.code === undefined || typeof value.code === "string")
  );
}

function isSession(value: unknown): value is Session {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "id", "workspaceRoot", "executionMode", "associatedWorktreeId",
      "worktreeRestoreAvailable", "forkedFrom", "automationOrigin", "projectless", "project", "worktree", "title", "taskStatus", "activeRunStatus",
      "createdAt", "updatedAt", "roots", "remoteConnection",
    ])
    && typeof value.id === "string"
    && typeof value.workspaceRoot === "string"
    && (value.roots === undefined || (Array.isArray(value.roots) && value.roots.length <= 64 && value.roots.every(isProjectRoot)))
    && (value.forkedFrom === undefined || isSessionForkSource(value.forkedFrom))
    && (value.remoteConnection === undefined || (value.projectless === true && isRemoteConnectionTarget(value.remoteConnection)))
    && (value.automationOrigin === undefined || isAutomationOrigin(value.automationOrigin))
    && (value.projectless === undefined || typeof value.projectless === "boolean")
    && (value.executionMode === undefined || ["local", "worktree"].includes(String(value.executionMode)))
    && (value.associatedWorktreeId === undefined || typeof value.associatedWorktreeId === "string")
    && (value.worktreeRestoreAvailable === undefined || typeof value.worktreeRestoreAvailable === "boolean")
    && (value.project === undefined || isSessionProject(value.project))
    && (value.worktree === undefined || isSessionWorktree(value.worktree))
    && (value.title === undefined || typeof value.title === "string")
    && (value.activeRunStatus === undefined || ["queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing"].includes(String(value.activeRunStatus)))
    && ["new", "in_progress", "completed", "failed", "canceled"].includes(String(value.taskStatus))
    && isNonNegativeInteger(value.createdAt)
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isSessionHandoff(value: unknown): value is SessionHandoffResult {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, [
      "id", "sessionId", "worktreeId", "workspaceRoot", "executionMode",
      "associatedWorktreeId", "projectless", "project", "worktree", "title", "taskStatus",
      "worktreeRestoreAvailable", "createdAt", "updatedAt",
    ])
    || typeof value.sessionId !== "string"
    || (value.worktreeId !== null && typeof value.worktreeId !== "string")
  ) return false;
  const session = { ...value };
  delete session.sessionId;
  delete session.worktreeId;
  return isSession(session);
}

function isSessionRestoreWorktree(value: unknown): value is SessionRestoreWorktreeResult {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, [
      "id", "sessionId", "worktreeId", "workspaceRoot", "executionMode",
      "associatedWorktreeId", "worktreeRestoreAvailable", "projectless", "project", "worktree",
      "title", "taskStatus", "createdAt", "updatedAt",
    ])
    || typeof value.sessionId !== "string"
    || typeof value.worktreeId !== "string"
  ) return false;
  const session = { ...value };
  delete session.sessionId;
  delete session.worktreeId;
  return isSession(session);
}

function isWorktreeSettings(value: unknown): value is WorktreeSettings {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["automaticCleanup", "managedWorktreeLimit", "updatedAt"])
    && typeof value.automaticCleanup === "boolean"
    && Number.isInteger(value.managedWorktreeLimit)
    && Number(value.managedWorktreeLimit) >= 1
    && Number(value.managedWorktreeLimit) <= 100
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isSessionProject(value: unknown): boolean {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["id", "name", "workspaceRoot", "gitAvailable"])
    && typeof value.id === "string"
    && (value.name === undefined || typeof value.name === "string")
    && typeof value.workspaceRoot === "string"
    && typeof value.gitAvailable === "boolean"
  );
}

function isProject(value: unknown): value is ProjectListResult["items"][number] {
  if (isProjectWorkspace(value)) return true;
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["id", "name", "workspaceRoot", "gitAvailable", "createdAt", "updatedAt"])
    && typeof value.id === "string"
    && (value.name === undefined || typeof value.name === "string")
    && typeof value.workspaceRoot === "string"
    && typeof value.gitAvailable === "boolean"
    && isNonNegativeInteger(value.createdAt)
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isProjectListResult(value: unknown): value is ProjectListResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["items"])
    && Array.isArray(value.items)
    && value.items.every(isProject)
  );
}

function isSessionWorktree(value: unknown): boolean {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "worktreeId", "projectId", "repositoryRoot", "worktreeRoot",
      "baseRef", "baseCommit", "branch", "state",
    ])
    && typeof value.worktreeId === "string"
    && typeof value.projectId === "string"
    && typeof value.repositoryRoot === "string"
    && typeof value.worktreeRoot === "string"
    && typeof value.baseRef === "string"
    && typeof value.baseCommit === "string"
    && (value.branch === null || typeof value.branch === "string")
    && ["active", "missing", "invalid", "deleted"].includes(String(value.state))
  );
}

function isSessionGitStatus(value: unknown): value is SessionGitStatus {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "worktreeId", "branch", "head", "baseRef", "baseCommit", "dirty",
      "stagedCount", "unstagedCount", "untrackedCount", "conflictCount", "observedAt",
      "stagedFiles", "unstagedFiles", "untrackedFiles", "conflictFiles",
    ])
    && (value.worktreeId === null || typeof value.worktreeId === "string")
    && (value.branch === null || typeof value.branch === "string")
    && typeof value.head === "string"
    && (value.baseRef === null || typeof value.baseRef === "string")
    && (value.baseCommit === null || typeof value.baseCommit === "string")
    && typeof value.dirty === "boolean"
    && isNonNegativeInteger(value.stagedCount)
    && isNonNegativeInteger(value.unstagedCount)
    && isNonNegativeInteger(value.untrackedCount)
    && isNonNegativeInteger(value.conflictCount)
    && isStringArray(value.stagedFiles)
    && isStringArray(value.unstagedFiles)
    && isStringArray(value.untrackedFiles)
    && isStringArray(value.conflictFiles)
    && isNonNegativeInteger(value.observedAt)
  );
}

function isWorkspaceDirectoryEntry(entry: unknown): boolean {
  return (
    isRecord(entry)
    && hasOnlyKeys(entry, ["name", "relativePath", "kind", "sizeBytes"])
    && typeof entry.name === "string"
    && typeof entry.relativePath === "string"
    && ["file", "directory"].includes(String(entry.kind))
    && (entry.sizeBytes === undefined || isNonNegativeInteger(entry.sizeBytes))
  );
}

function isWorkspaceDirectoryListing(value: unknown): value is WorkspaceDirectoryListing {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["path", "entries", "truncated"])
    && typeof value.path === "string"
    && typeof value.truncated === "boolean"
    && Array.isArray(value.entries)
    && value.entries.every(isWorkspaceDirectoryEntry)
  );
}

function isWorkspaceFileSearchResult(value: unknown): value is WorkspaceFileSearchResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["entries", "truncated"])
    && typeof value.truncated === "boolean"
    && Array.isArray(value.entries)
    && value.entries.every(isWorkspaceDirectoryEntry)
  );
}

function isWorkspaceAssetChunk(value: unknown): value is WorkspaceAssetChunk {
  return isRecord(value) && hasOnlyKeys(value, ["data", "version", "workspaceVersion", "mimeType", "sizeBytes", "nextOffset", "complete"])
    && typeof value.workspaceVersion === "string" && /^[a-f0-9]{64}$/.test(value.workspaceVersion)
    && typeof value.data === "string" && value.data.length <= 262144 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.data)
    && typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version)
    && typeof value.mimeType === "string" && isNonNegativeInteger(value.sizeBytes)
    && value.sizeBytes <= 32 * 1024 * 1024
    && isNonNegativeInteger(value.nextOffset) && value.nextOffset <= value.sizeBytes
    && typeof value.complete === "boolean" && value.complete === (value.nextOffset === value.sizeBytes);
}

function isWorkspaceFilePreview(value: unknown): value is WorkspaceFilePreview {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "path", "kind", "sizeBytes", "truncated", "content", "language", "reason", "version", "mimeType",
    ])
    && typeof value.path === "string"
    && ["text", "markdown", "code", "image", "pdf", "html", "unavailable"].includes(String(value.kind))
    && isNonNegativeInteger(value.sizeBytes)
    && typeof value.truncated === "boolean"
    && (value.version === undefined || typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version))
    && (value.mimeType === undefined || typeof value.mimeType === "string")
    && (value.content === undefined || typeof value.content === "string")
    && (value.language === undefined || typeof value.language === "string")
    && (value.reason === undefined || ["binary", "unsupported"].includes(String(value.reason)))
  );
}

function isCreateBranchResult(value: unknown): value is CreateBranchResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["sessionId", "worktreeId", "branch", "head"])
    && typeof value.sessionId === "string"
    && typeof value.worktreeId === "string"
    && typeof value.branch === "string"
    && typeof value.head === "string"
  );
}

function isSessionGitDiff(value: unknown): value is SessionGitDiff {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "scope", "compareRef", "baseCommit", "head", "dirty", "changedFiles",
      "unifiedDiff", "diffHash", "truncated", "additions", "deletions",
      "statsIncomplete", "fileStats", "observedAt",
    ])
    && ["head", "baseline"].includes(String(value.scope))
    && (value.compareRef === null || typeof value.compareRef === "string")
    && (value.baseCommit === null || typeof value.baseCommit === "string")
    && typeof value.head === "string"
    && typeof value.dirty === "boolean"
    && Array.isArray(value.changedFiles)
    && value.changedFiles.every((path) => typeof path === "string")
    && typeof value.unifiedDiff === "string"
    && typeof value.diffHash === "string"
    && typeof value.truncated === "boolean"
    && isNonNegativeInteger(value.additions)
    && isNonNegativeInteger(value.deletions)
    && typeof value.statsIncomplete === "boolean"
    && Array.isArray(value.fileStats)
    && value.fileStats.every(isSessionGitFileStat)
    && isNonNegativeInteger(value.observedAt)
  );
}

function isSessionGitFileStat(value: unknown): boolean {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["path", "additions", "deletions", "statsIncomplete"])
    && typeof value.path === "string"
    && isNonNegativeInteger(value.additions)
    && isNonNegativeInteger(value.deletions)
    && typeof value.statsIncomplete === "boolean"
  );
}

function isReviewComment(value: unknown): value is ReviewComment {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "id", "sessionId", "path", "scope", "side", "line", "body",
      "baseHead", "diffHash", "status", "createdAt", "updatedAt",
    ])
    && typeof value.id === "string"
    && typeof value.sessionId === "string"
    && typeof value.path === "string"
    && ["head", "baseline"].includes(String(value.scope))
    && ["old", "new"].includes(String(value.side))
    && isNonNegativeInteger(value.line)
    && value.line > 0
    && typeof value.body === "string"
    && typeof value.baseHead === "string"
    && typeof value.diffHash === "string"
    && ["active", "stale"].includes(String(value.status))
    && isNonNegativeInteger(value.createdAt)
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isSessionGitMutationResult(value: unknown): value is SessionGitMutationResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["head", "branch", "status"])
    && typeof value.head === "string"
    && (value.branch === null || typeof value.branch === "string")
    && isSessionGitStatus(value.status)
  );
}

function isSessionGitCommitResult(value: unknown): value is SessionGitCommitResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["head", "branch", "status", "commit"])
    && typeof value.head === "string"
    && (value.branch === null || typeof value.branch === "string")
    && isSessionGitStatus(value.status)
    && typeof value.commit === "string"
    && value.commit === value.head
  );
}

function isSessionGitSuggestCommitMessageResult(value: unknown): value is SessionGitSuggestCommitMessageResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["message", "source"])
    && typeof value.message === "string"
    && (value.source === "heuristic" || value.source === "model")
  );
}

function isSessionCheckpoint(value: unknown): value is SessionCheckpoint {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "id",
      "runId",
      "itemOrdinal",
      "creationSeq",
      "workspaceIdentityHash",
      "gitHead",
      "gitSnapshotId",
      "reconciliationRequired",
      "createdAt",
    ])
    && typeof value.id === "string"
    && typeof value.runId === "string"
    && isNonNegativeInteger(value.itemOrdinal)
    && isNonNegativeInteger(value.creationSeq)
    && typeof value.workspaceIdentityHash === "string"
    && (value.gitHead === null || typeof value.gitHead === "string")
    && (value.gitSnapshotId === null || typeof value.gitSnapshotId === "string")
    && typeof value.reconciliationRequired === "boolean"
    && isNonNegativeInteger(value.createdAt)
  );
}

function isCheckpointRewindResult(value: unknown): value is CheckpointRewindResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["checkpointId", "sessionId", "runId", "gitHead", "restoredAt"])
    && typeof value.checkpointId === "string"
    && typeof value.sessionId === "string"
    && typeof value.runId === "string"
    && typeof value.gitHead === "string"
    && isNonNegativeInteger(value.restoredAt)
  );
}

function isGitRemoteStatus(value: unknown): value is GitRemoteStatus {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["branch", "remotes", "upstream", "ahead", "behind"])
    && (value.branch === null || typeof value.branch === "string")
    && Array.isArray(value.remotes)
    && value.remotes.every((remote) => (
      isRecord(remote)
      && hasOnlyKeys(remote, ["name"])
      && typeof remote.name === "string"
    ))
    && (
      value.upstream === null
      || (
        isRecord(value.upstream)
        && hasOnlyKeys(value.upstream, ["remote", "branch"])
        && typeof value.upstream.remote === "string"
        && typeof value.upstream.branch === "string"
      )
    )
    && (value.ahead === null || isNonNegativeInteger(value.ahead))
    && (value.behind === null || isNonNegativeInteger(value.behind))
  );
}

function isGitFetchResult(value: unknown): value is GitFetchResult {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "branch", "remotes", "upstream", "ahead", "behind", "remote", "head",
  ])) return false;
  const { remote, head, ...status } = value;
  return typeof remote === "string" && typeof head === "string" && isGitRemoteStatus(status);
}

function isGitPullResult(value: unknown): value is GitPullResult {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "branch", "remotes", "upstream", "ahead", "behind", "remote", "head", "status",
  ])) return false;
  const { status, ...fetch } = value;
  return isGitFetchResult(fetch) && isSessionGitStatus(status) && status.head === value.head;
}

function isGitMergeResult(value: unknown): value is GitMergeResult {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    "head", "branch", "status", "operationState", "conflictFiles",
  ])) return false;
  const { operationState, conflictFiles, ...mutation } = value;
  return (
    isSessionGitMutationResult(mutation)
    && ["none", "merge", "rebase"].includes(String(operationState))
    && Array.isArray(conflictFiles)
    && conflictFiles.every((path) => typeof path === "string")
  );
}

function isSessionListResult(value: unknown): value is SessionListResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["items", "nextCursor"])
    && Array.isArray(value.items)
    && value.items.every(isSession)
    && (value.nextCursor === undefined || typeof value.nextCursor === "string")
  );
}

function isDeclaredOutputSummary(value: unknown): value is DeclaredOutputSummary {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "path", "executionRoot", "version", "sizeBytes", "runId", "itemId", "title",
    ])
    && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 512
    && typeof value.executionRoot === "string" && value.executionRoot.length > 0 && value.executionRoot.length <= 4096
    && typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version)
    && isNonNegativeInteger(value.sizeBytes)
    && typeof value.runId === "string" && value.runId.length > 0
    && typeof value.itemId === "string" && value.itemId.length > 0
    && (value.title === undefined || (typeof value.title === "string" && value.title.trim().length > 0 && value.title.length <= 120))
  );
}

function isSessionSnapshot(value: unknown): value is SessionSnapshot {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "session", "runs", "items", "stepResolutions",
      "previousItemId", "throughEventId", "inheritedHistory", "contextCompactions", "modelRetries", "declaredOutputs",
      "currentTodoList",
    ])
    && isSession(value.session)
    && (value.contextCompactions === undefined || Array.isArray(value.contextCompactions)
      && value.contextCompactions.every(isContextCompactionActivity))
    && (value.modelRetries === undefined || Array.isArray(value.modelRetries)
      && value.modelRetries.every(isModelRetryActivity))
    && (value.inheritedHistory === undefined || Array.isArray(value.inheritedHistory) && value.inheritedHistory.every((entry) => isInheritedHistoryEntry(entry)))
    && (value.declaredOutputs === undefined || Array.isArray(value.declaredOutputs)
      && value.declaredOutputs.every(isDeclaredOutputSummary))
    && (value.currentTodoList === undefined || isTodoListSnapshot(value.currentTodoList))
    && Array.isArray(value.runs)
    && value.runs.every(isRun)
    && Array.isArray(value.items)
    && value.items.every(isItem)
    && Array.isArray(value.stepResolutions)
    && value.stepResolutions.every(isStepResolutionReview)
    && (value.previousItemId === undefined || typeof value.previousItemId === "string")
    && (value.throughEventId === undefined || isNonNegativeInteger(value.throughEventId))
  );
}

function isStepResolutionReview(value: unknown): boolean {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "id", "stepId", "runId", "stepOrdinal", "snapshotHash", "requestHash",
      "ruleSnapshotId", "ruleSnapshotHash", "rules", "shadowed", "warnings",
    ])
    && typeof value.id === "string"
    && typeof value.stepId === "string"
    && typeof value.runId === "string"
    && isPositiveInteger(value.stepOrdinal)
    && isSha256(value.snapshotHash)
    && isSha256(value.requestHash)
    && typeof value.ruleSnapshotId === "string"
    && isSha256(value.ruleSnapshotHash)
    && Array.isArray(value.rules)
    && value.rules.every((rule) => (
      isRecord(rule)
      && hasOnlyKeys(rule, [
        "absolutePath", "relativePath", "filename", "contentHash", "byteCount",
        "includedByteCount", "directoryLevel", "selectionReason", "truncated",
      ])
      && typeof rule.absolutePath === "string"
      && typeof rule.relativePath === "string"
      && typeof rule.filename === "string"
      && isSha256(rule.contentHash)
      && isNonNegativeInteger(rule.byteCount)
      && isNonNegativeInteger(rule.includedByteCount)
      && isNonNegativeInteger(rule.directoryLevel)
      && [
        "eidos_override", "eidos_native", "compatibility_fallback",
      ].includes(String(rule.selectionReason))
      && typeof rule.truncated === "boolean"
    ))
    && Array.isArray(value.shadowed)
    && value.shadowed.every((candidate) => (
      isRecord(candidate)
      && hasOnlyKeys(candidate, [
        "absolutePath", "relativePath", "filename", "directoryLevel", "reason",
      ])
      && typeof candidate.absolutePath === "string"
      && typeof candidate.relativePath === "string"
      && typeof candidate.filename === "string"
      && isNonNegativeInteger(candidate.directoryLevel)
      && candidate.reason === "higher_precedence_candidate_selected"
    ))
    && Array.isArray(value.warnings)
    && value.warnings.every((warning) => (
      isRecord(warning)
      && hasOnlyKeys(warning, ["code", "path", "message"])
      && [
        "RULE_BUDGET_TRUNCATED", "RULE_READ_ERROR",
        "RULE_PATH_OUTSIDE_WORKSPACE",
      ].includes(String(warning.code))
      && typeof warning.path === "string"
      && typeof warning.message === "string"
    ))
  );
}

function isEventListResult(value: unknown): value is EventListResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["items", "hasMore", "throughEventId"])
    && Array.isArray(value.items)
    && value.items.every((event) => (
      isRecord(event)
      && hasOnlyKeys(event, [
        "eventContractVersion", "eventId", "eventType", "occurredAt",
        "sessionId", "runId", "payload",
      ])
      && event.eventContractVersion === 1
      && isPositiveInteger(event.eventId)
      && typeof event.eventType === "string"
      && isNonNegativeInteger(event.occurredAt)
      && (event.sessionId === undefined || typeof event.sessionId === "string")
      && (event.runId === undefined || typeof event.runId === "string")
      && isRecord(event.payload)
    ))
    && typeof value.hasMore === "boolean"
    && isNonNegativeInteger(value.throughEventId)
  );
}

function isRun(value: unknown): value is Run {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, [
      "id",
      "sessionId",
      "userInput",
      "status",
      "runtimeState",
      "modelId",
      "remoteModelId",
      "approvalMode",
      "workMode",
      "modelStepCount",
      "allowedActions",
      "createdAt",
      "startedAt",
      "updatedAt",
      "completedAt",
      "errorCode",
      "cancelRequestedAt",
      "cancelCompletedAt",
      "cancelFailureCode",
      "stopReason",
      "waitingFor",
      "termination",
      "sideEffectsMayExist",
      "reconciliationRequired",
      "extensionSnapshot",
      "activatedTools",
      "automationOrigin", "goalOrigin", "teamOrigin",
      "channelOrigin",
      "hookActivity",
    ])
  ) {
    return false;
  }
  return (
    typeof value.id === "string"
    && typeof value.sessionId === "string"
    && (value.userInput === undefined || typeof value.userInput === "string")
    && [
      "queued", "running", "waiting_input", "waiting_agents", "waiting_approval",
      "finalizing", "stopped", "succeeded", "failed", "canceled", "interrupted",
    ].includes(String(value.status))
    && (
      value.runtimeState === undefined
      || [
        "queued", "thinking", "tool_executing",
        "waiting_approval", "finalizing", "terminal",
      ].includes(String(value.runtimeState))
    )
    && (value.workMode === undefined || ["execute", "plan"].includes(String(value.workMode)))
    && (value.approvalMode === undefined || ["manual", "auto_review", "full_access"].includes(String(value.approvalMode)))
    && (value.channelOrigin === undefined || isChannelOrigin(value.channelOrigin))
    && (value.automationOrigin === undefined || isAutomationOrigin(value.automationOrigin))
    && (value.goalOrigin === undefined || isGoalRunOrigin(value.goalOrigin))
    && (value.teamOrigin === undefined || isTeamRunOrigin(value.teamOrigin))
    && (value.hookActivity === undefined || Array.isArray(value.hookActivity) && value.hookActivity.length <= 8 && value.hookActivity.every(item => isHookActivity(item)))
    && isModelId(value.modelId)
    && (value.remoteModelId === undefined || (
      typeof value.remoteModelId === "string"
      && Array.from(value.remoteModelId).length > 0
      && Array.from(value.remoteModelId).length <= 256
    ))
    && isNonNegativeInteger(value.modelStepCount)
    && (value.allowedActions === undefined || (
      Array.isArray(value.allowedActions)
      && value.allowedActions.every((action) => [
        "cancel", "approve", "reject",
      ].includes(String(action)))
    ))
    && isNonNegativeInteger(value.createdAt)
    && (value.startedAt === undefined || isNonNegativeInteger(value.startedAt))
    && isNonNegativeInteger(value.updatedAt)
    && (value.completedAt === undefined || isNonNegativeInteger(value.completedAt))
    && (value.errorCode === undefined || typeof value.errorCode === "string")
    && (
      value.cancelRequestedAt === undefined
      || isNonNegativeInteger(value.cancelRequestedAt)
    )
    && (
      value.cancelCompletedAt === undefined
      || isNonNegativeInteger(value.cancelCompletedAt)
    )
    && (
      value.cancelFailureCode === undefined
      || typeof value.cancelFailureCode === "string"
    )
    && (value.stopReason === undefined || typeof value.stopReason === "string")
    && (value.waitingFor === undefined || value.waitingFor === "background_tasks")
    && (value.termination === undefined || isRunTermination(value.termination))
    && (value.sideEffectsMayExist === undefined || typeof value.sideEffectsMayExist === "boolean")
    && (value.reconciliationRequired === undefined || typeof value.reconciliationRequired === "boolean")
    && (value.extensionSnapshot === undefined || isExtensionSnapshot(value.extensionSnapshot))
    && (value.activatedTools === undefined || (
      Array.isArray(value.activatedTools)
      && value.activatedTools.every((name) => typeof name === "string")
    ))
  );
}

type RuntimeContextUsage = Omit<ContextUsage, "windowTokens"> & {
  contextWindowTokens: number;
};

function isContextUsage(value: unknown): value is RuntimeContextUsage {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "activeTokens", "contextWindowTokens", "percentUsed", "source", "updatedAt",
    ])
    && isNonNegativeInteger(value.activeTokens)
    && isPositiveInteger(value.contextWindowTokens)
    && typeof value.percentUsed === "number"
    && Number.isFinite(value.percentUsed)
    && value.percentUsed >= 0
    && ["provider", "estimated"].includes(String(value.source))
    && (value.updatedAt === undefined || isNonNegativeInteger(value.updatedAt))
  );
}

function isContextUsageResult(
  value: unknown,
): value is { contextUsage?: RuntimeContextUsage } {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["contextUsage"])
    && (value.contextUsage === undefined || isContextUsage(value.contextUsage))
  );
}

function isDeletedSessionResult(value: unknown): value is { deletedSessionId: string } {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["deletedSessionId"])
    && typeof value.deletedSessionId === "string"
  );
}

function isDeletedProjectResult(value: unknown): value is DeleteProjectResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["deletedProjectId"])
    && typeof value.deletedProjectId === "string"
  );
}

function isItem(value: unknown): value is Item {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, [
      "id",
      "sessionId",
      "runId",
      "ordinal",
      "modelStepIndex",
      "kind",
      "status",
      "content",
      "incomplete",
      "contentBytes",
      "contentHash",
      "createdAt",
      "completedAt",
      "toolCall",
      "references",
    ])
  ) {
    return false;
  }
  const valid = (
    (value.references === undefined || (Array.isArray(value.references) && value.references.length <= 20 && value.references.every(isInputReference)))
    && typeof value.id === "string"
    && typeof value.sessionId === "string"
    && typeof value.runId === "string"
    && isNonNegativeInteger(value.ordinal)
    && ["user_message", "assistant_message", "file_change", "command_execution", "tool_call"].includes(String(value.kind))
    && ["in_progress", "completed", "failed", "declined", "canceled"].includes(String(value.status))
    && isNonNegativeInteger(value.createdAt)
    && (value.modelStepIndex === undefined || isNonNegativeInteger(value.modelStepIndex))
    && (value.content === undefined || typeof value.content === "string")
    && (value.contentBytes === undefined || isNonNegativeInteger(value.contentBytes))
    && (value.contentHash === undefined || (typeof value.contentHash === "string" && /^[a-f0-9]{64}$/.test(value.contentHash)))
    && (value.incomplete === undefined || typeof value.incomplete === "boolean")
    && (value.completedAt === undefined || isNonNegativeInteger(value.completedAt))
  );
  if (!valid) {
    return false;
  }
  return ["tool_call", "file_change", "command_execution"].includes(String(value.kind))
    ? isToolCall(value.toolCall)
    : value.toolCall === undefined;
}

function isToolContentChunk(value: unknown): value is ToolContentChunk {
  return isRecord(value)
    && hasOnlyKeys(value, ["data", "mimeType", "sizeBytes", "nextOffset", "complete", "sha256"])
    && typeof value.data === "string"
    && (value.mimeType === "image/png" || value.mimeType === "image/jpeg")
    && Number.isSafeInteger(value.sizeBytes) && (value.sizeBytes as number) > 0
    && Number.isSafeInteger(value.nextOffset) && (value.nextOffset as number) >= 0
    && typeof value.complete === "boolean"
    && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256);
}

function isToolTextPage(value: unknown): value is ToolTextPage {
  return isRecord(value)
    && hasOnlyKeys(value, ["content", "nextOffset", "totalCharacters", "sha256"])
    && typeof value.content === "string" && Array.from(value.content).length <= 16 * 1024
    && isNonNegativeInteger(value.nextOffset) && isNonNegativeInteger(value.totalCharacters)
    && value.nextOffset <= value.totalCharacters
    && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256);
}

function hasTextReference(value: Record<string, unknown>, prefix: string): boolean {
  const bytes = value[`${prefix}Bytes`];
  const hash = value[`${prefix}Hash`];
  return bytes === undefined && hash === undefined
    || isNonNegativeInteger(bytes) && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
}

function isToolApprovalReview(value: unknown): value is ToolApprovalReview {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["source", "decision", "reasonCode", "rationale", "risk", "durationMs"])
    && typeof value.source === "string" && ["model", "mode", "manual", "hook"].includes(value.source)
    && typeof value.decision === "string" && ["approve", "reject"].includes(value.decision)
    && typeof value.reasonCode === "string" && value.reasonCode.length >= 1 && value.reasonCode.length <= 100
    && typeof value.rationale === "string" && value.rationale.length >= 1 && value.rationale.length <= 1500
    && typeof value.risk === "string" && ["low", "medium", "high", "critical", "unknown"].includes(value.risk)
    && (value.durationMs === undefined || isNonNegativeInteger(value.durationMs))
  );
}

function isToolCall(value: unknown): value is ToolCall {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, [
      "id",
      "itemId",
      "modelStepIndex",
      "batchOrder",
      "providerCallId",
      "toolName",
      "status",
      "payloadKind",
      "argumentsJson",
      "displayIntent",
      "displayCommand",
      "resultJson",
      "startedAt",
      "completedAt",
      "approvalStatus",
      "approvalDecision",
      "approvalFeedback",
      "approvalReview",
      "changeDiff",
      "changeDiffBytes", "changeDiffHash", "resultBytes", "resultHash",
      "baseSha256",
      "provenance",
      "toolSetHash",
    ])
  ) {
    return false;
  }
  return (
    typeof value.id === "string"
    && typeof value.itemId === "string"
    && isNonNegativeInteger(value.modelStepIndex)
    && isNonNegativeInteger(value.batchOrder)
    && typeof value.providerCallId === "string"
    && typeof value.toolName === "string"
    && ["running", "completed", "failed", "canceled"].includes(String(value.status))
    && (value.payloadKind === undefined || ["function", "custom"].includes(String(value.payloadKind)))
    && (value.argumentsJson === undefined || typeof value.argumentsJson === "string")
    && (value.displayIntent === undefined || isShellDisplayIntent(value.displayIntent))
    && (value.displayCommand === undefined || typeof value.displayCommand === "string" && Array.from(value.displayCommand).length <= 16 * 1024)
    && (value.resultJson === undefined || typeof value.resultJson === "string")
    && isNonNegativeInteger(value.startedAt)
    && (value.completedAt === undefined || isNonNegativeInteger(value.completedAt))
    && (value.approvalStatus === undefined || ["pending", "resolved", "canceled"].includes(String(value.approvalStatus)))
    && (value.approvalDecision === undefined || ["approve", "reject"].includes(String(value.approvalDecision)))
    && (value.approvalFeedback === undefined || typeof value.approvalFeedback === "string")
    && (value.approvalReview === undefined || isToolApprovalReview(value.approvalReview))
    && (value.changeDiff === undefined || typeof value.changeDiff === "string")
    && hasTextReference(value, "changeDiff") && hasTextReference(value, "result")
    && (value.baseSha256 === undefined || typeof value.baseSha256 === "string")
    && (value.provenance === undefined || isToolProvenance(value.provenance))
    && (value.toolSetHash === undefined || typeof value.toolSetHash === "string")
  );
}

function isToolProvenance(value: unknown): value is ToolProvenance {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "kind", "sourceId", "sourceVersion", "contentHash",
      "pluginId", "serverId", "skillId", "displayTitle",
    ])
    && ["builtin", "skill", "mcp"].includes(String(value.kind))
    && typeof value.sourceId === "string"
    && typeof value.sourceVersion === "string"
    && typeof value.contentHash === "string"
    && (value.pluginId === undefined || typeof value.pluginId === "string")
    && (value.serverId === undefined || typeof value.serverId === "string")
    && (value.skillId === undefined || typeof value.skillId === "string")
    && (value.displayTitle === undefined || typeof value.displayTitle === "string")
  );
}

function projectApprovalToolProvenance(
  value: unknown,
): ToolProvenance | undefined {
  if (
    !isRecord(value)
    || !["builtin", "skill", "mcp"].includes(String(value.kind))
    || typeof value.sourceId !== "string"
    || typeof value.sourceVersion !== "string"
    || typeof value.contentHash !== "string"
    || (value.pluginId !== undefined && typeof value.pluginId !== "string")
    || (value.serverId !== undefined && typeof value.serverId !== "string")
    || (value.skillId !== undefined && typeof value.skillId !== "string")
    || (value.displayTitle !== undefined && typeof value.displayTitle !== "string")
  ) {
    return undefined;
  }
  return {
    kind: value.kind as "builtin" | "skill" | "mcp",
    sourceId: value.sourceId,
    sourceVersion: value.sourceVersion,
    contentHash: value.contentHash,
    ...(value.pluginId !== undefined ? { pluginId: value.pluginId } : {}),
    ...(value.serverId !== undefined ? { serverId: value.serverId } : {}),
    ...(value.skillId !== undefined ? { skillId: value.skillId } : {}),
    ...(value.displayTitle !== undefined ? { displayTitle: value.displayTitle } : {}),
  };
}

function isExtensionSnapshot(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "schemaVersion", "extensionContractVersion", "plugins",
      "skillCatalogHash", "mcpConfigHash", "excludedSkillIds", "skillCatalogIds", "skillLeaseVersion",
    ])
    && value.schemaVersion === 1
    && value.extensionContractVersion === 1
    && (value.skillLeaseVersion === undefined || value.skillLeaseVersion === null || value.skillLeaseVersion === 1)
    && (value.excludedSkillIds === undefined || (
      Array.isArray(value.excludedSkillIds) && value.excludedSkillIds.every((id) => typeof id === "string")
    ))
    && (value.skillCatalogIds === undefined || value.skillCatalogIds === null || (
      Array.isArray(value.skillCatalogIds) && value.skillCatalogIds.every((id) => typeof id === "string")
    ))
    && typeof value.skillCatalogHash === "string"
    && typeof value.mcpConfigHash === "string"
    && Array.isArray(value.plugins)
    && value.plugins.every((plugin) => (
      isRecord(plugin)
      && hasOnlyKeys(plugin, ["id", "version", "contentHash"])
      && typeof plugin.id === "string"
      && typeof plugin.version === "string"
      && typeof plugin.contentHash === "string"
    ))
  );
}

function isPluginRecord(value: unknown): value is PluginRecord {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "schemaVersion", "id", "name", "version", "description", "contentHash",
      "enabled", "status", "installedAt", "updatedAt",
      "compatibility", "hookReview", "presentation",
    ])
    && value.schemaVersion === 1
    && (value.compatibility === undefined || isPluginCompatibility(value.compatibility))
    && (value.hookReview === undefined || isPluginHookReview(value.hookReview))
    && (value.presentation === undefined || isPluginPresentation(value.presentation))
    && ["id", "name", "version", "description", "contentHash"].every(
      (key) => typeof value[key] === "string",
    )
    && typeof value.enabled === "boolean"
    && ["installed", "removed"].includes(String(value.status))
    && isNonNegativeInteger(value.installedAt)
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isPluginListResult(value: unknown): value is { plugins: PluginRecord[] } {
  return isRecord(value) && hasOnlyKeys(value, ["plugins"])
    && Array.isArray(value.plugins) && value.plugins.every(isPluginRecord);
}

function isSkillMetadata(value: unknown): value is SkillMetadata {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "schemaVersion", "qualifiedId", "name", "description", "pluginId",
      "pluginVersion", "pluginHash", "contentHash", "sourceKind", "enabled", "available", "icon",
    ])
    && ["system", "user", "plugin", "project"].includes(String(value.sourceKind))
    && typeof value.enabled === "boolean"
    && typeof value.available === "boolean"
    && (value.icon === undefined || value.icon === null || typeof value.icon === "string")
    && value.schemaVersion === 1
    && [
      "qualifiedId", "name", "description", "pluginId",
      "pluginVersion", "pluginHash", "contentHash",
    ].every((key) => typeof value[key] === "string")
  );
}

function isSkillDetail(value: unknown): value is SkillDetail {
  return isRecord(value) && hasOnlyKeys(value, ["qualifiedId", "content", "body", "directory"])
    && ["qualifiedId", "content", "body", "directory"].every((key) => typeof value[key] === "string");
}

function isSkillRemoval(value: unknown): value is SkillRemoval {
  return isRecord(value) && hasOnlyKeys(value, ["qualifiedId", "removed", "cleanupPending"])
    && typeof value.qualifiedId === "string" && value.removed === true
    && typeof value.cleanupPending === "boolean";
}

function isSkillListResult(value: unknown): value is { skills: SkillMetadata[] } {
  return isRecord(value) && hasOnlyKeys(value, ["skills"])
    && Array.isArray(value.skills) && value.skills.every(isSkillMetadata);
}

const MCP_PERMISSION_PROFILES: readonly string[] = ["connector", "workspace_read", "browser"];

function isMcpServerRecord(value: unknown): value is McpServerRecord {
  return (
    isRecord(value)
    && hasOnlyKeys(value, [
      "schemaVersion", "pluginId", "pluginVersion", "pluginHash", "serverId",
      "executable", "cwd", "argv", "envNames", "permissionProfile",
      "startupTimeoutSeconds", "toolTimeoutSeconds", "declaredEnabled",
      "consented", "available", "errorCode", "updatedAt",
      "remote",
    ])
    && value.schemaVersion === 1
    && (value.remote === undefined || isRemoteMcpInfo(value.remote))
    && ["pluginId", "pluginVersion", "pluginHash", "serverId", "executable"].every(
      (key) => typeof value[key] === "string",
    )
    && (value.cwd === undefined || typeof value.cwd === "string")
    && Array.isArray(value.argv) && value.argv.every((item) => typeof item === "string")
    && Array.isArray(value.envNames) && value.envNames.every((item) => typeof item === "string")
    && MCP_PERMISSION_PROFILES.includes(String(value.permissionProfile))
    && isPositiveInteger(value.startupTimeoutSeconds)
    && isPositiveInteger(value.toolTimeoutSeconds)
    && typeof value.declaredEnabled === "boolean"
    && typeof value.consented === "boolean"
    && typeof value.available === "boolean"
    && (value.errorCode === undefined || typeof value.errorCode === "string")
    && isNonNegativeInteger(value.updatedAt)
  );
}

function isMcpServerListResult(value: unknown): value is { servers: McpServerRecord[] } {
  return isRecord(value) && hasOnlyKeys(value, ["servers"])
    && Array.isArray(value.servers) && value.servers.every(isMcpServerRecord);
}

function isMcpServerRemoval(value: unknown): value is McpServerRemoval {
  return isRecord(value) && hasOnlyKeys(value, ["serverId", "removed"])
    && typeof value.serverId === "string" && value.removed === true;
}

function isExtensionSnapshotResult(value: unknown): value is ExtensionSnapshotResult {
  return (
    isRecord(value)
    && hasOnlyKeys(value, ["plugins", "skills", "servers", "throughEventId"])
    && Array.isArray(value.plugins) && value.plugins.every(isPluginRecord)
    && Array.isArray(value.skills) && value.skills.every(isSkillMetadata)
    && Array.isArray(value.servers) && value.servers.every(isMcpServerRecord)
    && isNonNegativeInteger(value.throughEventId)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

export function isAbsoluteFsPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.includes("\0")) return false;
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function projectApprovalFileSystemAccess(value: unknown): CommandApprovalRequest["additionalFileSystemAccess"] {
  if (!Array.isArray(value) || !value.every((entry) =>
    isRecord(entry) && isAbsoluteFsPath(entry.path)
    && ["read", "write", "execute", "deny"].includes(String(entry.access))
    && typeof entry.recursive === "boolean")) return undefined;
  return value.map((entry) => ({
    path: entry.path as string,
    access: entry.access as "read" | "write" | "execute" | "deny",
    recursive: entry.recursive as boolean,
  }));
}

function approvalRequestFrom(
  message: { jsonrpc: "2.0"; id: string; method: string; params: unknown },
): ApprovalRequest | undefined {
  if (message.method !== "item/requestApproval" || !isRecord(message.params)) {
    return undefined;
  }
  const params = message.params;
  const common = (
    typeof params.sessionId === "string"
    && typeof params.runId === "string"
    && typeof params.itemId === "string"
    && typeof params.toolCallId === "string"
    && typeof params.summary === "string"
  );
  if (!common) {
    return undefined;
  }
  if (params.reviewFallback !== undefined && (
    typeof params.reviewFallback !== "string" || params.reviewFallback.length > 1500
  )) return undefined;
  const reviewFallback = params.reviewFallback as string | undefined;
  if (params.requiresHumanConfirmation !== undefined && typeof params.requiresHumanConfirmation !== "boolean") return undefined;
  if (params.riskWarning !== undefined && (typeof params.riskWarning !== "string" || params.riskWarning.length > 1500)) return undefined;
  if (params.requiresHumanConfirmation === true && (typeof params.riskWarning !== "string" || !params.riskWarning.trim())) return undefined;
  const requiresHumanConfirmation = params.requiresHumanConfirmation as boolean | undefined;
  const riskWarning = params.riskWarning as string | undefined;
  // Task-scoped approvals of files, commands and MCP tools. Browser and
  // permission requests carry their own required scope below.
  const taskGrantScope = params.grantScope === "run" ? "run" as const : undefined;
  if (
    params.grantScope !== undefined && taskGrantScope === undefined
    && params.kind !== "browser_access" && params.kind !== "permission_request"
  ) return undefined;
  if (params.kind === "file_change") {
    if (typeof params.diff !== "string" || !hasTextReference(params, "diff")) {
      return undefined;
    }
    if (params.sandboxPermissions !== undefined && !["use_default", "with_additional_permissions", "require_escalated"].includes(String(params.sandboxPermissions))) return undefined;
    if (params.additionalPermissions != null && !isRecord(params.additionalPermissions)) return undefined;
    const fileSystem = isRecord(params.additionalPermissions) ? params.additionalPermissions.fileSystem : undefined;
    const additionalFileSystemAccess = projectApprovalFileSystemAccess(fileSystem);
    if (fileSystem !== undefined && additionalFileSystemAccess === undefined) return undefined;
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "file_change",
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      diff: params.diff as string,
      diffBytes: typeof params.diffBytes === "number" ? params.diffBytes : undefined,
      diffHash: typeof params.diffHash === "string" ? params.diffHash : undefined,
      sandboxPermissions: params.sandboxPermissions as FileApprovalRequest["sandboxPermissions"],
      additionalFileSystemAccess,
      grantScope: taskGrantScope,
    };
  }
  if (params.kind === "external_tool") {
    const provenance = projectApprovalToolProvenance(params.provenance);
    if (
      typeof params.toolName !== "string"
      || !isRecord(params.arguments)
      || provenance === undefined
      || !MCP_PERMISSION_PROFILES.includes(String(params.permissionProfile))
      || !isPositiveInteger(params.timeoutSeconds)
      || !Array.isArray(params.envNames)
      || !params.envNames.every((name) => typeof name === "string")
    ) {
      return undefined;
    }
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "external_tool",
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      toolName: params.toolName as string,
      arguments: params.arguments as Record<string, unknown>,
      provenance,
      permissionProfile: params.permissionProfile as McpPermissionProfile,
      timeoutSeconds: params.timeoutSeconds as number,
      envNames: [...(params.envNames as string[])],
      grantScope: taskGrantScope,
    };
  }
  if (params.kind === "browser_access") {
    const provenance = projectApprovalToolProvenance(params.provenance);
    if (
      typeof params.toolName !== "string"
      || !isRecord(params.arguments)
      || provenance === undefined
      || params.grantScope !== "session"
      || (params.profile !== "default" && params.profile !== "user")
      || params.access !== "interact"
      || params.permissionProfile !== "browser"
      || !isPositiveInteger(params.timeoutSeconds)
    ) {
      return undefined;
    }
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "browser_access",
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      toolName: params.toolName as string,
      arguments: params.arguments as Record<string, unknown>,
      grantScope: "session",
      profile: params.profile,
      access: "interact",
      provenance,
      permissionProfile: "browser",
      timeoutSeconds: params.timeoutSeconds as number,
    };
  }
  if (params.kind === "permission_request") {
    const permissions = params.permissions;
    if (params.grantScope !== "run" || !isRecord(permissions)) return undefined;
    const network = permissions.network;
    const entries = permissions.fileSystem;
    if (network !== undefined && (!isRecord(network) || typeof network.enabled !== "boolean")) return undefined;
    if (entries !== undefined && (!Array.isArray(entries) || !entries.every((entry) =>
      isRecord(entry) && isAbsoluteFsPath(entry.path)
      && ["read", "write", "execute"].includes(String(entry.access))
      && typeof entry.recursive === "boolean"))) return undefined;
    if ([params.reason, params.command, params.cwd].some((value) => value != null && typeof value !== "string")) return undefined;
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "permission_request",
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      grantScope: "run",
      permissions: {
        network: isRecord(network) ? { enabled: network.enabled as boolean } : undefined,
        fileSystem: Array.isArray(entries) ? entries.map((entry) => ({
          path: entry.path as string,
          access: entry.access as "read" | "write" | "execute",
          recursive: entry.recursive as boolean,
        })) : undefined,
      },
      reason: typeof params.reason === "string" ? params.reason : undefined,
      command: typeof params.command === "string" ? params.command : undefined,
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
    };
  }
  if (params.kind === "network_access") {
    if (
      typeof params.toolName !== "string"
      || !Array.isArray(params.hosts)
      || params.hosts.length === 0
      || !params.hosts.every((host) => typeof host === "string")
      || typeof params.target !== "string"
    ) {
      return undefined;
    }
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "network_access",
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      toolName: params.toolName as string,
      hosts: [...(params.hosts as string[])],
      target: params.target as string,
      grantScope: taskGrantScope,
    };
  }
  if (
    params.kind === "command_execution"
    && (params.remoteTarget === undefined || (
      isRemoteConnectionTarget(params.remoteTarget) && params.requiresHumanConfirmation === true
      && params.cwd === params.remoteTarget.directory
    ))
    && typeof params.command === "string"
    && typeof params.cwd === "string"
    && typeof params.networkEnabled === "boolean"
    && isPositiveInteger(params.timeoutSeconds)
    && (
      params.executionMode === undefined
      || ["default_sandbox", "expanded_sandbox", "unsandboxed"].includes(String(params.executionMode))
    )
    && (
      params.sandboxPermissions === undefined
      || ["use_default", "with_additional_permissions", "require_escalated"].includes(String(params.sandboxPermissions))
    )
    && [params.additionalReadAccess, params.additionalWriteAccess, params.additionalExecutableAccess]
      .every((paths) => paths === undefined || (Array.isArray(paths) && paths.every((path) => typeof path === "string")))
    && (params.reason === undefined || typeof params.reason === "string")
    && (params.escalationReason === undefined || typeof params.escalationReason === "string")
    && (params.attemptOrdinal === undefined || params.attemptOrdinal === 0 || params.attemptOrdinal === 1)
  ) {
    const additionalFileSystemAccess = projectApprovalFileSystemAccess(params.additionalFileSystemAccess);
    if (params.additionalFileSystemAccess !== undefined && additionalFileSystemAccess === undefined) return undefined;
    return {
      id: message.id,
      sessionId: params.sessionId as string,
      runId: params.runId as string,
      itemId: params.itemId as string,
      toolCallId: params.toolCallId as string,
      kind: "command_execution",
      remoteTarget: params.remoteTarget,
      reviewFallback,
      requiresHumanConfirmation,
      riskWarning,
      summary: params.summary as string,
      command: params.command as string,
      cwd: params.cwd as string,
      networkEnabled: params.networkEnabled as boolean,
      displayIntent: isShellDisplayIntent(params.displayIntent) ? params.displayIntent : undefined,
      timeoutSeconds: params.timeoutSeconds as number,
      executionMode: (params.executionMode ?? "default_sandbox") as NonNullable<CommandApprovalRequest["executionMode"]>,
      sandboxPermissions: (params.sandboxPermissions ?? "use_default") as NonNullable<CommandApprovalRequest["sandboxPermissions"]>,
      additionalReadAccess: [...(params.additionalReadAccess as string[] | undefined ?? [])],
      additionalWriteAccess: [...(params.additionalWriteAccess as string[] | undefined ?? [])],
      additionalExecutableAccess: [...(params.additionalExecutableAccess as string[] | undefined ?? [])],
      additionalFileSystemAccess,
      reason: (params.reason as string | undefined) ?? "",
      escalationReason: (params.escalationReason as string | undefined) ?? "",
      attemptOrdinal: (params.attemptOrdinal ?? 0) as 0 | 1,
      grantScope: taskGrantScope,
    };
  }
  return undefined;
}

function isShellDisplayIntent(value: unknown): value is string {
  return typeof value === "string" && Array.from(value).length <= 120;
}
import { isContextDetails, isContextCompactionRecord, isContextCompactionActivity, isModelRetryActivity } from "../shared/context-management.js";
import type { ContextDetails, ContextCompactionRecord } from "../shared/context-management.js";
import { isResourceCleanupResponse, isResourceStatus, isResourceRetryResponse, type ResourceCleanupResponse, type ResourceStatus, type ResourceRetryRequest, type ResourceRetryResponse } from "../shared/managed-resources.js";
