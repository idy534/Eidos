import type {
  Item,
  Run,
  RuntimeNotification,
  RuntimeStatus,
  Project,
  Session,
  SessionSnapshot,
} from "./contracts.js";
export { terminalRunPresentation, type RunStatusPresentation } from "./run-presentation.js";
import { mergeContextCompactions } from "./context-compaction.js";
import { mergeModelRetries } from "./model-retry.js";
import { pathBasename } from "./platform.js";
import { t } from "../../shared/i18n/index.js";


export interface ProjectSessionGroup {
  key: string;
  projectId?: string;
  project?: Project;
  projectless: boolean;
  workspaceRoot: string;
  displayName: string;
  gitAvailable: boolean;
  createdAt: number;
  sessions: Session[];
}

export type PinnedSidebarEntry =
  | { kind: "project"; project: ProjectSessionGroup }
  | { kind: "session"; session: Session; project: ProjectSessionGroup };

export function sidebarTargetKey(target: import("../../shared/sidebar.js").SidebarTarget): string {
  return `${target.kind}:${target.id}`;
}

/** Pin references change placement; the original Project/Session facts stay intact. */
export function projectSidebarGroups(
  groups: ProjectSessionGroup[],
  pins: readonly import("../../shared/sidebar.js").SidebarTarget[],
): { pinned: PinnedSidebarEntry[]; projects: ProjectSessionGroup[] } {
  const pinnedProjects = new Set(pins.filter((pin) => pin.kind === "project").map((pin) => pin.id));
  const pinnedSessions = new Set(pins.filter((pin) => pin.kind === "session").map((pin) => pin.id));
  const projectById = new Map(groups.filter((group) => group.projectId).map((group) => [group.projectId, group]));
  const sessionById = new Map(groups.flatMap((project) => project.sessions.map((session) => [session.id, { project, session }] as const)));
  const filterSessions = (group: ProjectSessionGroup): ProjectSessionGroup => ({
    ...group, sessions: group.sessions.filter((session) => !pinnedSessions.has(session.id)),
  });
  const pinned: PinnedSidebarEntry[] = [];
  const seen = new Set<string>();
  for (const pin of pins) {
    const key = `${pin.kind}:${pin.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (pin.kind === "project") {
      const group = projectById.get(pin.id);
      if (group && !group.projectless) pinned.push({ kind: "project", project: filterSessions(group) });
    } else {
      const entry = sessionById.get(pin.id);
      if (entry) pinned.push({ kind: "session", ...entry });
    }
  }
  return {
    pinned,
    projects: groups.filter((group) => group.projectless || !pinnedProjects.has(group.projectId ?? ""))
      .map(filterSessions).filter((group) => !group.projectless || group.sessions.length > 0),
  };
}

export type TaskStatusTone = "success" | "progress" | "waiting" | "error";

export type SessionTooltipStatusTone = TaskStatusTone | "neutral";

export interface TaskStatusPresentation {
  label: string;
  tone: TaskStatusTone;
  spinning: boolean;
}

export interface SessionTooltipStatusPresentation {
  label: string;
  tone: SessionTooltipStatusTone;
  live: boolean;
}

export function taskStatusPresentation(
  status: Session["taskStatus"],
  completedRead = false,
  activeRunStatus?: Session["activeRunStatus"],
): TaskStatusPresentation | undefined {
  if (activeRunStatus === "waiting_agents") return { label: t("等待子任务"), tone: "progress", spinning: false };
  if (activeRunStatus === "waiting_input") return { label: t("等待回答"), tone: "waiting", spinning: false };
  if (activeRunStatus === "waiting_approval") return { label: t("等待批准"), tone: "waiting", spinning: false };
  switch (status) {
    case "completed":
      return completedRead
        ? undefined
        : { label: t("未读完成"), tone: "success", spinning: false };
    case "in_progress":
      return { label: t("进行中"), tone: "progress", spinning: true };
    case "failed":
      return { label: t("失败"), tone: "error", spinning: false };
    case "new":
    case "canceled":
      return undefined;
  }
}

export function sessionTooltipStatusPresentation(
  status: Session["taskStatus"],
  completedRead = false,
  activeRunStatus?: Session["activeRunStatus"],
): SessionTooltipStatusPresentation {
  if (activeRunStatus === "waiting_approval") return { label: t("等待批准"), tone: "waiting", live: false };
  if (activeRunStatus === "waiting_input") return { label: t("等待回答"), tone: "waiting", live: false };
  if (activeRunStatus === "waiting_agents") return { label: t("等待子任务"), tone: "progress", live: false };
  if (activeRunStatus === "queued") return { label: t("已排队"), tone: "progress", live: true };
  if (activeRunStatus === "finalizing") return { label: t("正在收尾"), tone: "progress", live: true };
  if (activeRunStatus === "running") return { label: t("进行中"), tone: "progress", live: true };
  switch (status) {
    case "completed":
      return completedRead
        ? { label: t("已完成"), tone: "success", live: false }
        : { label: t("未读完成"), tone: "success", live: false };
    case "in_progress":
      return { label: t("进行中"), tone: "progress", live: true };
    case "failed":
      return { label: t("失败"), tone: "error", live: false };
    case "canceled":
      return { label: t("已取消"), tone: "neutral", live: false };
    case "new":
      return { label: t("未开始"), tone: "neutral", live: false };
  }
}

export function taskStatusFromRun(
  run: Pick<Run, "status" | "reconciliationRequired">
): Session["taskStatus"] {
  if (["queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing"].includes(run.status)) {
    return "in_progress";
  }
  if (run.status === "succeeded") {
    return "completed";
  }
  if (["failed", "stopped", "interrupted"].includes(run.status)) {
    return "failed";
  }
  return "canceled";
}

export function sessionActivityAt(
  session: Pick<Session, "createdAt" | "updatedAt">,
): number {
  return Math.max(session.createdAt, session.updatedAt || 0);
}

export function compareSessionsByActivity(
  left: Pick<Session, "id" | "createdAt" | "updatedAt">,
  right: Pick<Session, "id" | "createdAt" | "updatedAt">,
): number {
  return (
    sessionActivityAt(right) - sessionActivityAt(left)
    || right.createdAt - left.createdAt
    || left.id.localeCompare(right.id)
  );
}

export function groupSessionsByProject(
  sessions: Session[],
  projects: Project[] = [],
): ProjectSessionGroup[] {
  const grouped = new Map<string, Omit<ProjectSessionGroup, "createdAt" | "sessions"> & {
    sessions: Session[];
  }>();

  for (const project of projects) {
    grouped.set(project.id, {
      key: project.id,
      projectId: project.id,
      project,
      projectless: false,
      workspaceRoot: project.workspaceRoot,
      displayName: project.name?.trim() || basename(project.workspaceRoot),
      gitAvailable: project.gitAvailable,
      sessions: [],
    });
  }

  for (const session of sessions) {
    const project = session.project;
    const worktree = session.worktree;
    const projectless = session.projectless === true;
    // The fallback is only for old event fixtures. Runtime session/list and
    // session/read always provide the explicit Project projection.
    const key = projectless ? "projectless" : project?.id ?? `workspace:${session.workspaceRoot}`;
    const workspaceRoot = project?.workspaceRoot ?? (projectless ? "" : session.workspaceRoot);
    const existing = grouped.get(key);
    if (existing) {
      existing.sessions.push(session);
    } else {
      const sessionProject = projectless || project === undefined
        ? undefined
        : {
            id: project.id,
            ...(project.name ? { name: project.name } : {}),
            workspaceRoot: project.workspaceRoot,
            gitAvailable: project.gitAvailable,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          };
      grouped.set(key, {
        key,
        ...(project?.id
          ? { projectId: project.id }
          : worktree?.projectId
            ? { projectId: worktree.projectId }
            : {}),
        ...(sessionProject ? { project: sessionProject } : {}),
        projectless,
        workspaceRoot,
        displayName: projectless ? t("最近") : project?.name?.trim() || basename(workspaceRoot),
        gitAvailable: projectless ? false : project?.gitAvailable ?? worktree !== undefined,
        sessions: [session],
      });
    }
  }
  return [...grouped.values()].map((group) => ({
    ...group,
    createdAt: group.project?.createdAt
      ?? Math.min(...group.sessions.map((session) => session.createdAt)),
    sessions: [...group.sessions].sort(compareSessionsByActivity),
  })).sort((left, right) => {
    // "最近"组始终固定在最底部
    if (left.projectless) return 1;
    if (right.projectless) return -1;
    return right.createdAt - left.createdAt || left.displayName.localeCompare(right.displayName);
  });
}

function basename(path: string): string {
  return pathBasename(path);
}


export interface SnapshotReadToken {
  readonly generation: number;
  readonly sessionId: string;
}

export class SnapshotReadCoordinator {
  private generation = 0;
  private selectedSessionId: string | undefined;
  private throughEventId = 0;

  select(sessionId: string): SnapshotReadToken {
    this.selectedSessionId = sessionId;
    this.throughEventId = 0;
    return this.nextToken(sessionId);
  }

  refresh(sessionId: string): SnapshotReadToken | undefined {
    if (this.selectedSessionId !== sessionId) {
      return undefined;
    }
    return this.nextToken(sessionId);
  }

  accept(
    token: SnapshotReadToken,
    snapshot: SessionSnapshot,
  ): SessionSnapshot | undefined {
    if (
      !this.isCurrent(token)
      || snapshot.session.id !== token.sessionId
      || (snapshot.throughEventId ?? 0) < this.throughEventId
    ) {
      return undefined;
    }
    this.throughEventId = snapshot.throughEventId ?? 0;
    return snapshot;
  }

  isCurrent(token: SnapshotReadToken): boolean {
    return (
      token.generation === this.generation
      && token.sessionId === this.selectedSessionId
    );
  }

  private nextToken(sessionId: string): SnapshotReadToken {
    this.generation += 1;
    return { generation: this.generation, sessionId };
  }
}

function applyItemDeltaToContent(
  kind: Item["kind"],
  status: Item["status"],
  content: string,
  delta: string,
  offset: number | undefined,
): string {
  if (kind === "assistant_message" && status !== "in_progress") return content;
  if (offset !== undefined) {
    if (offset < content.length) {
      if (offset + delta.length <= content.length) {
        return content;
      }
      return content + delta.slice(content.length - offset);
    }
    return content + delta;
  }
  return content + delta;
}

export function applyNotification(
  snapshot: SessionSnapshot | undefined,
  notification: RuntimeNotification,
): SessionSnapshot | undefined {
  if (notification.method === "run/queueChanged") {
    return applyQueuedRunChange(snapshot, notification.params.change);
  }
  if (!snapshot || !("sessionId" in notification.params) || notification.params.sessionId !== snapshot.session.id) {
    return snapshot;
  }
  if (notification.method === "session/titleUpdated") {
    return {
      ...snapshot,
      session: {
        ...snapshot.session,
        title: notification.params.title,
      },
    };
  }
  if (notification.method === "context/compactionUpdated") {
    const activity = notification.params.activity;
    if (!snapshot.runs.some((run) => run.id === activity.runId)
      || activity.eventId <= (snapshot.throughEventId ?? 0)) return snapshot;
    return { ...snapshot, contextCompactions: mergeContextCompactions(snapshot.contextCompactions, [activity]) };
  }
  if (notification.method === "model/retryUpdated") {
    const activity = notification.params.activity;
    if (!snapshot.runs.some((run) => run.id === activity.runId)
      || activity.eventId <= (snapshot.throughEventId ?? 0)) return snapshot;
    return { ...snapshot, modelRetries: mergeModelRetries(snapshot.modelRetries, [activity]) };
  }
  if (
    notification.method === "run/started"
    || notification.method === "run/updated"
    || notification.method === "run/completed"
  ) {
    return { ...snapshot, runs: upsertRun(snapshot.runs, notification.params.run) };
  }
  if (notification.method === "item/delta") {
    let changed = false;
    const nextItems = snapshot.items.map((item) => {
      if (item.id !== notification.params.itemId) return item;
      const content = item.content ?? "";
      const nextContent = applyItemDeltaToContent(
        item.kind,
        item.status,
        content,
        notification.params.delta,
        notification.params.offset,
      );
      if (nextContent === content && item.content !== undefined) return item;
      if (nextContent === content) return item;
      changed = true;
      return { ...item, content: nextContent };
    });
    return changed ? { ...snapshot, items: nextItems } : snapshot;
  }
  if (
    notification.method === "approval/requested"
    || notification.method === "approval/resolved"
    || notification.method === "approval/canceled"
  ) {
    return snapshot;
  }
  if (!("item" in notification.params)) {
    return snapshot;
  }
  const incoming = notification.params.item;
  const existing = snapshot.items.find((item) => item.id === incoming.id);
  if (notification.method === "item/started" && existing) return snapshot;
  let merged: Item = existing?.content !== undefined && incoming.content === undefined
    ? { ...incoming, content: existing.content }
    : incoming;
  if (existing?.toolCall && incoming.toolCall) {
    const mergedToolCall = { ...existing.toolCall, ...incoming.toolCall };
    if (incoming.toolCall.displayIntent === undefined) delete mergedToolCall.displayIntent;
    if (incoming.toolCall.displayCommand === undefined) delete mergedToolCall.displayCommand;
    if (mergedToolCall.argumentsJson === undefined || mergedToolCall.argumentsJson === "{}" || mergedToolCall.argumentsJson === "") {
      if (existing.toolCall.argumentsJson && existing.toolCall.argumentsJson !== "{}" && existing.toolCall.argumentsJson !== "") {
        mergedToolCall.argumentsJson = existing.toolCall.argumentsJson;
      } else if (mergedToolCall.argumentsJson === undefined) {
        delete mergedToolCall.argumentsJson;
      }
    }
    merged = { ...merged, toolCall: mergedToolCall };
  }
  return { ...snapshot, items: upsertItem(snapshot.items, merged) };
}

type DeltaNotification = Extract<RuntimeNotification, { method: "item/delta" }>;

function flushDeltaBatch(
  snapshot: SessionSnapshot | undefined,
  deltas: readonly DeltaNotification[],
): SessionSnapshot | undefined {
  if (!snapshot || deltas.length === 0) return snapshot;
  const grouped = new Map<string, DeltaNotification[]>();
  for (const notice of deltas) {
    if (notice.params.sessionId !== snapshot.session.id) continue;
    let bucket = grouped.get(notice.params.itemId);
    if (!bucket) {
      bucket = [];
      grouped.set(notice.params.itemId, bucket);
    }
    bucket.push(notice);
  }
  if (grouped.size === 0) return snapshot;
  let changed = false;
  const nextItems = snapshot.items.map((item) => {
    const itemDeltas = grouped.get(item.id);
    if (!itemDeltas) return item;
    const initial = item.content ?? "";
    let content = initial;
    for (const notice of itemDeltas) {
      content = applyItemDeltaToContent(
        item.kind,
        item.status,
        content,
        notice.params.delta,
        notice.params.offset,
      );
    }
    if (content === initial) return item;
    changed = true;
    return { ...item, content };
  });
  return changed ? { ...snapshot, items: nextItems } : snapshot;
}

export function applyNotifications(
  snapshot: SessionSnapshot | undefined,
  notifications: readonly RuntimeNotification[],
): SessionSnapshot | undefined {
  if (notifications.length === 0) return snapshot;
  let current = snapshot;
  let pendingDeltas: DeltaNotification[] = [];
  for (const notification of notifications) {
    if (notification.method === "item/delta") {
      pendingDeltas.push(notification);
      continue;
    }
    if (pendingDeltas.length > 0) {
      current = flushDeltaBatch(current, pendingDeltas);
      pendingDeltas = [];
    }
    current = applyNotification(current, notification);
  }
  if (pendingDeltas.length > 0) {
    current = flushDeltaBatch(current, pendingDeltas);
  }
  return current;
}

export function isQueuedMessage(run: Run): boolean {
  return run.status === "queued" && run.startedAt === undefined && !run.inherited;
}

export function applyQueuedRunChange(
  snapshot: SessionSnapshot | undefined,
  change: import("../../shared/queued-runs.js").QueuedRunChange,
): SessionSnapshot | undefined {
  if (!snapshot || snapshot.session.id !== change.sessionId) return snapshot;
  if (change.kind !== "updated") {
    return {
      ...snapshot,
      runs: snapshot.runs.filter((run) => run.id !== change.runId),
      items: snapshot.items.filter((item) => item.runId !== change.runId),
    };
  }
  const run = snapshot.runs.find((run) => run.id === change.runId);
  if (!run || !isQueuedMessage(run) || run.updatedAt > change.updatedAt) return snapshot;
  return {
    ...snapshot,
    runs: snapshot.runs.map((run) => run.id === change.runId && isQueuedMessage(run) && run.updatedAt <= change.updatedAt
      ? { ...run, userInput: change.userInput, updatedAt: change.updatedAt } : run),
    items: snapshot.items.map((item) => item.runId === change.runId && item.kind === "user_message"
      ? { ...item, content: change.userInput } : item),
  };
}

export const RUNTIME_ERROR_MESSAGES: Record<string, string> = {
  get REMOTE_CONNECTION_UNAVAILABLE() { return t("该 SSH 连接已移除。请选择其他连接并新建会话。"); },
  get REMOTE_CONNECTION_LIMIT() { return t("已达到 SSH 连接数量上限。"); },
  get SSH_FULL_ACCESS_CONFIRMATION_REQUIRED() { return t("请先确认当前 SSH 账号的完全访问权限。"); },
  get SSH_HOST_KEY_INVALID() { return t("请输入有效的主机公钥。"); },
  get SSH_HOST_KEY_MISMATCH() { return t("服务器的主机密钥与已保存的公钥不匹配。"); },
  get SSH_AGENT_UNAVAILABLE() { return t("本机 SSH Agent 没有可用密钥。请先用 ssh-add 加载密钥。"); },
  get SSH_AUTHENTICATION_FAILED() { return t("服务器拒绝了 SSH 认证。请检查用户名和 SSH Agent 中的密钥。"); },
  get SSH_CONNECTION_FAILED() { return t("无法连接 SSH 服务器。请检查主机、端口和网络。"); },
  get SSH_CONNECTION_UNAVAILABLE() { return t("该 SSH 连接已移除。"); },
  get SSH_DIRECTORY_UNAVAILABLE() { return t("服务器无法进入指定目录。请检查路径和账号权限。"); },
  get SSH_TIMEOUT() { return t("测试 SSH 连接超时。"); },
  get SSH_EXEC_UNCONFIRMED() { return t("服务器没有确认 SSH 执行请求。"); },
  get SSH_EXIT_MISSING() { return t("服务器关闭了 SSH 通道，连接测试未完成。"); },
  get SSH_DISCONNECTED() { return t("连接测试时 SSH 断开。"); },
  get SSH_CANCELED() { return t("SSH 连接测试已取消。"); },
  get PROJECT_CONFIGURATION_CONFLICT() { return t("项目配置已经变化，请关闭并重新打开编辑窗口。"); },
  get AGENT_DEFINITION_INVALID() { return t("智能体配置无效，请检查名称、用途说明、指令和 TOML 格式。"); },
  get AGENT_DEFINITION_EXISTS() { return t("智能体名称或配置文件已经存在，请使用其他名称。"); },
  get AGENT_DEFINITION_CONFLICT() { return t("智能体配置已经变化，请刷新并重新打开后再修改。"); },
  get AGENT_DEFINITION_IO_ERROR() { return t("智能体配置不可读写，请检查文件和目录权限。"); },
  get AGENT_DEFINITION_BUSY() { return t("智能体配置正在被修改，请稍后重试。"); },
  get AGENT_DEFINITION_WRITE_UNCERTAIN() { return t("操作未能确认，智能体配置可能已经变化。请刷新列表并检查文件。"); },
  get AGENT_MODEL_NOT_AVAILABLE() { return t("智能体模型不可用，请选择已配置且支持工具调用的模型。"); },
  get AGENT_MODEL_PROVIDER_MISMATCH() { return t("智能体的提供商与模型配置不匹配，请重新选择。"); },
  get AGENT_MODEL_REASONING_INVALID() { return t("智能体模型不支持所选思考强度，请重新选择。"); },
  get AUTOMATION_SCHEDULE_NOT_SUPPORTED() { return t("时间规则不受支持。固定间隔请选择 10 分钟、30 分钟或 1 小时。"); },
  get AUTOMATION_TIME_IN_PAST() { return t("执行时间已过去，请设置未来时间。"); },
  get AUTOMATION_NOT_FOUND() { return t("这个定时任务已不存在，请刷新列表。"); },
  get AUTOMATION_REVISION_CONFLICT() { return t("任务已被修改，请重新打开后再编辑。"); },
  get AUTOMATION_TARGET_UNAVAILABLE() { return t("目标会话或项目已不可用，请检查执行位置。"); },
  get AUTOMATION_MODEL_UNAVAILABLE() { return t("任务模型不可用，请重新选择模型。"); },
  get AUTOMATION_SOURCE_NOT_ALLOWED() { return t("当前执行不能修改这个定时任务。"); },
  get AUTOMATION_OPERATION_CONFLICT() { return t("请求标识已使用，请重新操作。"); },
  get AUTOMATION_VERIFICATION_REQUIRED() { return t("上次执行的操作结果需要核验，请先查看原执行记录。"); },
  get AUTOMATION_CANCELED() { return t("操作已停止，计划没有修改。"); },
  get AUTOMATION_CONFIRMATION_REQUIRED() { return t("开启完全访问需要在定时任务页面由用户确认。"); },
  get AUTOMATION_SESSION_BUSY() { return t("目标会话忙碌，本次执行已跳过。"); },
  get GOAL_NOT_FOUND() { return t("当前目标或会话已不存在，请重新读取。"); },
  get GOAL_REVISION_CONFLICT() { return t("目标已变化，请重新读取后再操作。"); },
  get GOAL_INVALID_STATE() { return t("当前目标不能执行这个操作，请重新查看目标状态。"); },
  get GOAL_SOURCE_NOT_ALLOWED() { return t("请在主会话中管理目标。"); },
  get GOAL_SESSION_BUSY() { return t("会话正在处理其他输入，目标稍后继续。"); },
  get TEAM_MEMBER_HAS_CHANGES() { return t("这名成员有未整合的变更。请先让 Lead 整合，或放弃变更后移除。"); },
  get TEAM_MEMBER_RUNNING() { return t("这名成员正在运行，请等它停止后再操作。"); },
  get TEAM_PROPOSAL_INACTIVE() { return t("团队提议已失效，Lead 的运行已结束或已被处理。"); },
  get TEAM_NOT_ACTIVE() { return t("团队已解散或不可用，请刷新后重试。"); },
  get TEAM_TASK_CONFLICT() { return t("任务状态已变化，请刷新后重试。"); },
  get TEAM_WORKSPACE_UNAVAILABLE() { return t("这名成员没有独立 Worktree，或 Worktree 当前不可用。"); },
  get TEAM_INVALID_REQUEST() { return t("团队操作无效，请检查成员、任务或消息后重试。"); },
  get SKILL_CATALOG_UNAVAILABLE() { return t("技能列表暂时无法读取，请检查技能文件后重试。"); },
  get SKILL_UNAVAILABLE() { return t("技能已不存在或内容无法读取，请重新打开设置。"); },
  get PLUGIN_UNAVAILABLE() { return t("插件文件已变化或版本不匹配。请刷新列表，重新导入并审阅插件。"); },
  get HOOK_CONFIGURATION_CHANGED() { return t("Hook 配置已变化或无法读取。请刷新后重新审阅。"); },
  get SYSTEM_SKILL_PROTECTED() { return t("系统技能不能卸载，你可以将它禁用。"); },
  get RUNTIME_NOT_INITIALIZED() { return t("Runtime 尚未就绪，请稍后重试。"); },
  get PROTOCOL_VERSION_UNSUPPORTED() { return t("桌面端与 Runtime 版本不兼容，请重启或更新 Eidos。"); },
  get RUN_ALREADY_ACTIVE() { return t("当前已有一个 Run 正在执行，请先等待完成或取消。"); },
  get RESOURCE_NOT_FOUND() { return t("请求的 Session、Project 或 Run 已不存在，请刷新后重试。"); },
  get INVALID_STATE() { return t("当前状态不允许执行这个操作，请刷新后重试。"); },
  get PERSONAL_WORKTREE_HAS_CHANGES() { return t("有活动的工作树里还有未提交的改动。请先打开对应会话提交或放弃，再清空。现在什么都没有删除。"); },
  get PERSONAL_REPLY_OTHER_PROJECT() { return t("这条回复属于另一个项目，请先切换到那个项目再回复。"); },
  get PERSONAL_REPLY_OTHER_MODEL() { return t("这条回复来自另一个模型，请先切回原来的模型再回复。"); },
  get PERSONAL_REPLY_EXPIRED() { return t("这条回复或选项已经更新，请查看最新的回复。"); },
  get QUEUED_RUN_ALREADY_STARTED() { return t("这条消息已开始执行，无法修改队列"); },
  get STEER_TARGET_UNAVAILABLE() { return t("当前任务已结束或正在停止，消息仍保留在队列中"); },
  get QUEUED_RUN_STEER_UNSUPPORTED() { return t("当前任务无法接收这条消息的引用或计划，消息仍保留在队列中"); },
  get QUEUED_RUN_INPUT_CONFLICT() { return t("这条排队消息已被修改，请重新打开后编辑。"); },
  get APPROVAL_NO_LONGER_PENDING() { return t("这个审批已经失效，无需再次处理。"); },
  get WORKSPACE_BOUNDARY_VIOLATION() { return t("所选路径超出 Workspace 安全边界，操作已拒绝。"); },
  get WORKSPACE_SENSITIVE_PATH() { return t("所选路径受 Eidos 保护，无法添加引用或读取预览。"); },
  get SANDBOX_UNAVAILABLE() { return t("Shell 沙箱当前不可用，命令未执行。"); },
  get STORAGE_HEALTH_ONLY() { return t("状态存储需要修复；当前仅提供健康检查，未执行任何业务操作。"); },
  get SENSITIVE_CONTENT_REJECTED() { return t("内容包含受保护信息，已在写入或发送前拒绝。"); },
  get SENSITIVE_SCAN_FAILED() { return t("内容安全扫描未完成，原文未被发送或保存。"); },
  get INVALID_SESSION_TITLE() { return t("任务标题不能为空，请换一个标题。"); },
  get SESSION_HAS_ACTIVE_RUN() { return t("任务仍在执行，请先取消或等待完成后再删除。"); },
  get GIT_WORKTREE_NOT_MANAGED() { return t("这个项目没有可用的 Managed Worktree，无法读取 Git 变更。"); },
  get REPOSITORY_NOT_FOUND() { return t("所选工作空间不存在或不是目录。"); },
  get WORKSPACE_IDENTITY_UNAVAILABLE() { return t("工作空间身份无法确认，操作已停止。"); },
  get WORKSPACE_FILE_CHANGED() { return t("文件已更新，请刷新预览。"); },
  get WORKSPACE_PREVIEW_UNSUPPORTED() { return t("当前文件类型不支持内嵌预览。"); },
  get GIT_DIFF_CHANGED() { return t("文件差异已变化，请刷新后重新选择修改块。"); },
  get GIT_HUNK_UNAVAILABLE() { return t("此修改不能按块操作，请使用整文件操作。"); },
  get GIT_PATCH_UNAVAILABLE() { return t("无法读取文本修改块，请使用整文件审阅。"); },
  get WORKSPACE_FILE_NOT_FOUND() { return t("文件不存在或已被移除。请从当前文件树重新选择。"); },
  get WORKTREE_CREATE_FAILED() { return t("Managed Worktree 创建失败，请稍后重试。"); },
  get WORKTREE_PERSISTENCE_FAILED() { return t("Managed Worktree 状态写入失败，请稍后重试。"); },
  get WORKTREE_RECOVERY_REQUIRED() { return t("Managed Worktree 需要恢复，请在设置中恢复后重试。"); },
  get WORKTREE_RESTORE_REQUIRED() { return t("本地工作树需要恢复。请先恢复工作树，再更改工作环境。"); },
  get HANDOFF_NOT_SUPPORTED() { return t("当前任务不支持更改工作环境。"); },
  get HANDOFF_SOURCE_CHANGED() { return t("当前工作环境已经发生变化。请刷新后重试。"); },
  get HANDOFF_TARGET_CHANGED() { return t("目标工作环境已经发生变化。请刷新后重试。"); },
  get HANDOFF_LOCAL_CONFLICT() { return t("当前工作树的修改无法安全同步到本地。请先处理本地冲突。"); },
  get HANDOFF_GIT_CONFLICT() { return t("当前版本状态存在冲突，无法安全更改工作环境。"); },
  get LOCAL_CHANGES_BASE_MISMATCH() { return t("当前工作区的 HEAD 与起始 Ref 不一致，未复制本地修改。"); },
  get WORKTREE_SOURCE_CHANGED() { return t("源工作区在创建过程中发生变化，操作已停止。"); },
  get WORKTREE_LOCAL_CHANGES_CONFLICT() { return t("当前本地修改无法安全应用到 Worktree。"); },
  get WORKTREE_INCLUDE_INVALID() { return t(".worktreeinclude 包含不安全或无效路径。"); },
  get WORKTREE_INCLUDE_FAILED() { return t("环境文件复制失败，Worktree 未完成创建。"); },
  get WORKTREE_REQUIRED() { return t("只有 Worktree 任务可以创建分支。"); },
  get WORKTREE_ALREADY_ATTACHED() { return t("这个 Worktree 已经绑定分支。"); },
  get BRANCH_ALREADY_EXISTS() { return t("这个分支已经存在。"); },
  get WORKTREE_BRANCH_IN_USE() { return t("这个分支已经在其他 Worktree 中使用。"); },
  get BRANCH_INVALID() { return t("分支名无效，请输入合法的 Git 分支名。"); },
  get WORKTREE_BRANCH_CREATE_FAILED() { return t("分支创建失败，请稍后重试。"); },
  get WORKTREE_BRANCH_STATE_CHANGED() { return t("Worktree 的分支状态发生变化，请恢复后重试。"); },
  get LOCAL_REQUIRED() { return t("只有 Local 任务可以切换或创建本地分支。"); },
  get SESSION_FORK_FAILED() { return t("会话分叉未能保存，请重试。"); },
  get SESSION_FORK_WORKTREE_FAILED() { return t("分叉工作树未能创建，请查看工作区状态后重试。"); },
  get SESSION_FORK_CANCELED() { return t("会话分叉已取消。"); },
  get SESSION_FORK_HISTORY_LIMIT() { return t("会话历史超过分叉上限（20,000 条记录或 128 MiB）。"); },
  get GIT_OBSERVATION_UNAVAILABLE() { return t("Git 状态暂时无法完整读取，请稍后重试。"); },
  get GIT_WORKTREE_NOT_FOUND() { return t("任务绑定的 Worktree 记录已不存在。"); },
  get GIT_WORKTREE_MISSING() { return t("任务绑定的 Worktree 目录已不存在。"); },
  get GIT_WORKTREE_INVALID() { return t("任务绑定的 Worktree 已失效，请停止在其中执行任务。"); },
  get GIT_REVIEW_FAILED() { return t("Git 变更读取失败，请刷新后重试。"); },
  get GIT_BRANCH_REQUIRED() { return t("请先把当前 Worktree 绑定到分支，再执行该 Git 操作。"); },
  get GIT_BRANCH_NOT_FOUND() { return t("本地分支不存在，请刷新后重试。"); },
  get GIT_BRANCH_SWITCH_FAILED() { return t("本地分支切换失败，请刷新后重试。"); },
  get GIT_BRANCH_CHANGED() { return t("本地分支或提交已变化。请确认当前状态后再切换。"); },
  get GIT_BRANCH_OCCUPIED() { return t("这个分支已被另一个工作树检出。可以从它新建独立工作树。"); },
  get GIT_CHECKOUT_CONFLICT() { return t("切换会覆盖现有文件。请保留这些文件后再重试。"); },
  get GIT_BRANCH_CREATE_FAILED() { return t("本地分支创建失败，请稍后重试。"); },
  get GIT_WORKFLOW_BUSY() { return t("当前任务仍在运行。请等待或取消 Run 后再执行 Git 操作。"); },
  get GIT_NOTHING_STAGED() { return t("当前没有已 Stage 的改动可以提交。"); },
  get GIT_IDENTITY_UNAVAILABLE() { return t("Git commit identity 不可用。请配置 user.name 和 user.email。"); },
  get GIT_CONFLICT() { return t("Git Index 仍有未解决冲突。请先处理冲突。"); },
  get GIT_REMOTE_REQUIRED() { return t("当前仓库有多个 Remote。请先配置当前分支的 upstream。"); },
  get GIT_REMOTE_NOT_FOUND() { return t("所选 Git Remote 已不存在。请刷新后重试。"); },
  get GIT_UPSTREAM_NOT_FOUND() { return t("当前分支没有可用的 upstream。"); },
  get GIT_REMOTE_UNSUPPORTED() { return t("当前 Remote transport 不受 Eidos 支持。"); },
  get GIT_REMOTE_TIMEOUT() { return t("Remote Git 操作超时。请检查网络后重试。"); },
  get GIT_REMOTE_CANCELED() { return t("Remote Git 操作已取消。"); },
  get GIT_REMOTE_FAILED() { return t("Remote Git 操作失败。请检查网络和系统 Git 凭据后重试。"); },
  get GIT_REMOTE_OUTCOME_UNCERTAIN() { return t("上一次 Git 操作可能已产生外部变更。请先刷新并检查 Git/远端状态；再次执行将作为新的 Git 操作。"); },
  get GIT_WORKTREE_DIRTY() { return t("当前 Workspace 有未提交改动。该操作要求干净工作区。"); },
  get GIT_REMOTE_BEHIND() { return t("本地分支落后于 Remote。请先 Pull。"); },
  get GIT_REMOTE_DIVERGED() { return t("本地分支与 Remote 已分叉。Eidos 不会自动合并或 Rebase。"); },
  get GIT_OPERATION_IN_PROGRESS() { return t("该 Git 操作仍在进行。请刷新状态后继续。"); },
  get GIT_MERGE_NOT_IN_PROGRESS() { return t("当前没有进行中的 Merge。"); },
  get GIT_MERGE_TARGET_INVALID() { return t("Merge target 无效。请刷新 branch 列表。"); },
  get GIT_REBASE_NOT_IN_PROGRESS() { return t("当前没有进行中的 Rebase。"); },
  get GIT_REBASE_TARGET_INVALID() { return t("Rebase target 无效。请刷新 branch 列表。"); },
  get REVIEW_DIFF_CHANGED() { return t("文件 Diff 已变化。请刷新后重新添加 Review Comment。"); },
  get REVIEW_ANCHOR_INVALID() { return t("Review Comment 的行位置已无效，请重新选择 Diff 行。"); },
  get REVIEW_COMMENT_ID_REUSED() { return t("Review Comment 标识已被使用。请重试。"); },
  get REVIEW_COMMENT_NOT_FOUND() { return t("Review Comment 已不存在。请刷新后重试。"); },
  get WORKSPACE_IDENTITY_CHANGED() { return t("任务目录的身份已经变化，Run 未启动。请刷新后重试。"); },
  get WORKTREE_DIRTY() { return t("任务仍有未提交或冲突的变更，不能删除。"); },
  get WORKTREE_DELETE_FAILED() { return t("任务的 Worktree 删除失败，请稍后重试。"); },
  get SESSION_PERSISTENCE_FAILED() { return t("任务状态写入失败。Worktree 已保留或可安全重试。"); },
  get PROJECT_HAS_SESSIONS() { return t("项目下还有任务，请先删除任务后再删除项目。"); },
  get SIDEBAR_PIN_LIMIT_REACHED() { return t("置顶数量已达到上限，请先取消部分置顶。"); },
  get SIDEBAR_PERSISTENCE_FAILED() { return t("置顶保存失败，请重试。"); },
  get PROJECT_WORKTREE_RECOVERY_REQUIRED() { return t("项目的 Managed Worktree 仍需恢复，暂时不能删除项目。"); },
  get PROJECT_PERSISTENCE_FAILED() { return t("项目状态写入失败，请稍后重试。"); },
  get PROJECT_WORKSPACE_INVALID() { return t("项目文件夹不可用。请检查所选文件夹后重试。"); },
  get MODEL_NOT_AVAILABLE() { return t("所选模型当前不可用，请重新选择。"); },
  get INTERNAL_ERROR() { return t("发生内部错误，请稍后重试。"); },
};

export function runtimeBusinessCode(cause: unknown): string | undefined {
  const message = cause instanceof Error ? cause.message : "";
  const match = message.match(/EIDOS_RUNTIME_ERROR:([A-Z_]+)/);
  return match?.[1];
}

export function userFacingError(cause: unknown): string {
  const code = runtimeBusinessCode(cause);
  if (code) return RUNTIME_ERROR_MESSAGES[code] ?? t("发生内部错误，请稍后重试。");
  if (cause instanceof Error && cause.message === "这个审批已经失效。") {
    return t("这个审批已经失效。");
  }
  return t("操作失败，请稍后重试。");
}

// ---------------------------------------------------------------------------
// ComposerMode state machine
// ---------------------------------------------------------------------------

/**
 * Represents the UI state of the Composer input area.
 *
 * State constraints:
 * - A session MUST have at most one activeRun at a time.
 * - `starting` is a transient state while the IPC call is in-flight.
 * - `read_only` takes precedence over all run-based states.
 * - `idle` is the only state where a new Run can be started.
 */
export type ComposerMode =
  | "idle"               // No active run; can input and start
  | "starting"           // startRun IPC call in-flight; block double submit
  | "running"            // Run is executing; show cancel if allowed
  | "waiting_approval"   // Approval card is the primary entry point
  | "finalizing"         // Run wrapping up; draft editing remains available
  | "read_only";         // execution unavailable; draft editing remains available

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>([
  "queued", "running", "waiting_input", "waiting_agents", "waiting_approval", "finalizing",
]);

/**
 * Derives the Composer UI mode from observable state.
 * This is a pure function — no side effects, fully testable.
 *
 * @param storageHealthy - true when storageHealth.state === "ready"
 * @param activeRun - the active (non-terminal) run for the current session, if any
 * @param isStarting - true while startRun IPC call is in-flight
 */
export function deriveComposerMode(
  storageHealthy: boolean,
  activeRun: Run | undefined,
  isStarting: boolean,
): ComposerMode {
  // read_only takes precedence over everything
  if (!storageHealthy) return "read_only";

  // Transient starting state (IPC in-flight, no activeRun yet)
  if (isStarting && !activeRun) return "starting";

  if (!activeRun) return "idle";

  // Map Run status → ComposerMode
  switch (activeRun.status) {
    case "waiting_approval":
      return "waiting_approval";
    case "finalizing":
      return "finalizing";
    case "queued":
    case "running":
    default:
      return "running";
  }
}

/**
 * Find the active (non-terminal) run in a list of runs.
 * Returns the most recent active run (last in array order).
 */
export function findActiveRun(runs: Run[]): Run | undefined {
  const latest = [...runs].reverse();
  return latest.find((run) => run.status === "waiting_approval")
    ?? latest.find((run) => run.status !== "queued" && ACTIVE_RUN_STATUSES.has(run.status))
    ?? runs.find((run) => run.status === "queued");
}

// ---------------------------------------------------------------------------
// Runtime Presentation — unified across Sidebar, Settings, and RuntimeGate
// ---------------------------------------------------------------------------

/**
 * A unified presentation record for the Runtime connection state.
 * Used in Sidebar indicator, RuntimeSettings, and the startup gate.
 */
export interface RuntimePresentation {
  /** Short label, accessible text for status dot */
  label: string;
  /** Colour tone for the indicator */
  tone: "success" | "warning" | "danger" | "neutral";
  /** Optional extended description */
  description?: string;
  /** Whether to show an animation (connecting, reconnecting) */
  animated?: boolean;
}

export function deriveRuntimePresentation(status: RuntimeStatus): RuntimePresentation {
  switch (status.state) {
    case "starting":
      return {
        label: t("正在启动"),
        tone: "neutral",
        description: t("正在建立安全沙箱与 Runtime 协议握手…"),
        animated: true,
      };
    case "error":
      return {
        label: t("连接失败"),
        tone: "danger",
        description: status.message,
      };
    case "ready": {
      const health = status.storageHealth;
      if (health.state === "health_only") {
        return {
          label: t("只读模式"),
          tone: "warning",
          description: t("状态存储处于只读健康模式（{{code}}），不会执行 Run 或写入状态。", { code: health.code ?? "unknown" }),
        };
      }
      return {
        label: t("Runtime 就绪"),
        tone: "success",
      };
    }
  }
}


export function upsertRun(runs: Run[], incoming: Run): Run[] {
  const existingIndex = runs.findIndex((run) => run.id === incoming.id);
  if (existingIndex < 0) {
    return [...runs, incoming];
  }
  const existing = runs[existingIndex];
  if (existing && incoming.updatedAt < existing.updatedAt) {
    // Ignore stale incoming run
    return runs;
  }
  return runs.map((run, index) => index === existingIndex ? incoming : run);
}

function upsertItem(items: Item[], incoming: Item): Item[] {
  const existing = items.findIndex((item) => item.id === incoming.id);
  if (existing < 0) {
    return [...items, incoming];
  }
  return items.map((item, index) => index === existing ? incoming : item);
}
