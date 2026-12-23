import type { ReactNode, SyntheticEvent } from "react";
import type { Item, ToolCall } from "../../contracts.js";
import { RUNTIME_ERROR_MESSAGES } from "../../session-state.js";
import { TeamIcon } from "../InputPicker.js";
import { GitBranchIcon, HistoryIcon } from "../MenuIcons.js";
import { toolFilePaths } from "../ResultFiles.js";
import { MEMBER_ROLE_LABELS, TASK_STATUS_LABELS, memberRolePillClass } from "./team-labels.js";
import { t } from "../../../../shared/i18n/index.js";

const TEAM_COORDINATION_TOOLS = new Set([
  "team_propose",
  "team_add_member",
  "team_remove_member",
  "team_task",
  "team_post",
  "team_read",
  "team_wait",
]);

const TEAM_TOOL_NAMES = new Set([...TEAM_COORDINATION_TOOLS, "team_integrate"]);

export function isTeamTool(name: string): boolean {
  return TEAM_TOOL_NAMES.has(name);
}

export function isTeamCoordinationTool(name: string): boolean {
  return TEAM_COORDINATION_TOOLS.has(name);
}

// Local JSON parsing helpers --------------------------------------------------

function parseObj(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function objField(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strField(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

function arrField(source: Record<string, unknown>, key: string): unknown[] {
  const value = source[key];
  return Array.isArray(value) ? value : [];
}

function compactLine(text: string, max = 36): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return "";
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function isTeamReconciliationGate(result: Record<string, unknown>): boolean {
  const code = strField(result, "code").toUpperCase();
  return code === "RECONCILIATION_REQUIRED" || code === "TOOL_RECONCILIATION_REQUIRED"
    || code.endsWith("_RECONCILIATION_REQUIRED");
}

function isTeamToolError(item: Item, toolCall: ToolCall, result: Record<string, unknown>): boolean {
  const nonSuccess = typeof result.outcome === "string" && result.outcome !== "success";
  return Boolean(
    nonSuccess
    || item.status === "failed"
    || item.status === "declined"
    || item.status === "canceled"
    || toolCall.status === "failed"
    || toolCall.status === "canceled"
    || isTeamReconciliationGate(result),
  );
}

const TEAM_ERROR_LABELS: Readonly<Record<string, string | undefined>> = {
  team_not_active: RUNTIME_ERROR_MESSAGES.TEAM_NOT_ACTIVE,
  team_member_has_changes: RUNTIME_ERROR_MESSAGES.TEAM_MEMBER_HAS_CHANGES,
  team_member_running: RUNTIME_ERROR_MESSAGES.TEAM_MEMBER_RUNNING,
  team_proposal_inactive: RUNTIME_ERROR_MESSAGES.TEAM_PROPOSAL_INACTIVE,
  get team_task_not_found() { return t("未找到对应任务"); },
  get team_task_forbidden() { return t("当前角色无权执行该任务操作"); },
  get team_task_blocked() { return t("任务仍被前置依赖阻塞"); },
  get team_task_state_conflict() { return t("任务状态已变化，无法执行该操作"); },
  get team_task_version_conflict() { return t("任务已被其他人修改，需要重新读取后再更新"); },
  get team_task_key_exists() { return t("任务标识已存在"); },
  get team_task_limit() { return t("团队任务数量已达上限"); },
  get team_evidence_required() { return t("提交验收需要附带工具执行证据"); },
  get team_task_reason_required() { return t("退回或重开任务需要填写原因"); },
  get team_gate_milestone_required() { return t("关口任务必须归属某个里程碑"); },
  get team_member_not_found() { return t("未找到对应成员"); },
  get team_recipient_not_found() { return t("消息收件人无效"); },
  get team_direct_single_recipient() { return t("私聊仅支持单名收件人"); },
  get team_message_empty_or_too_large() { return t("消息为空或超出长度限制"); },
  get team_message_not_found() { return t("未找到对应消息"); },
  get team_member_limit() { return t("团队成员数量已达上限"); },
  team_workspace_unavailable: RUNTIME_ERROR_MESSAGES.TEAM_WORKSPACE_UNAVAILABLE,
  get team_integrate_target_invalid() { return t("整合目标无效"); },
  get delivery_failed() { return t("未找到可整合的成员工作区变更"); },
};

function formatTeamError(result: Record<string, unknown>, status: Item["status"]): string {
  if (isTeamReconciliationGate(result)) return t("未执行：与尚未确认的操作冲突");
  const code = strField(result, "code");
  const rawSummary = strField(result, "summary");
  if (code === "team_task_hook_blocked" && rawSummary) {
    return rawSummary.replace(/^A TeamTaskCompleted Hook kept the task open:\s*/i, t("完成前校验未通过："));
  }
  const mapped = code ? TEAM_ERROR_LABELS[code] : undefined;
  if (mapped) return mapped;
  if (rawSummary && !rawSummary.startsWith("The request was not applied.")) return rawSummary;
  if (status === "declined") return t("操作已拒绝");
  if (status === "canceled") return t("操作已取消");
  return code || t("执行失败");
}

function formatRecipient(token: string): string {
  if (token === "all") return t("全体");
  if (token === "user") return t("你");
  if (token === "lead") return "lead";
  return `@${token}`;
}

function formatRecipients(tokens: readonly string[], toAll: boolean): string {
  if (toAll || tokens.includes("all")) return t("全体");
  const formatted = tokens.filter(Boolean).map(formatRecipient);
  if (formatted.length === 0) return t("团队");
  if (formatted.length <= 2) return formatted.join(t("、"));
  return t("{{formatted}} 等 {{count}} 人", { formatted: formatted.slice(0, 2).join(t("、")), count: formatted.length });
}

// Semantic Icons (14x14, 1.3px stroke matching ExecutionFeed) -----------------

function TeamTaskToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
      <path d="M5.5 8.1l1.7 1.7 3.3-3.5" />
    </svg>
  );
}

function TeamMessageToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.9a1.7 1.7 0 0 1-1.7 1.7H7.2L4.2 13.3V10.8H4.7A1.7 1.7 0 0 1 3 9.1V4.2z" />
    </svg>
  );
}

function TeamDirectToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.6" />
      <path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" />
    </svg>
  );
}

function TeamReadToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2h5.5L13 5.5V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" />
      <path d="M9.5 2v3.5H13" />
      <path d="M6 8.5h4" />
      <path d="M6 11.5h3" />
    </svg>
  );
}

function TeamWaitingDots() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="5.5" r="1.3" />
      <circle cx="5" cy="10.5" r="1.3" />
      <circle cx="11" cy="5.5" r="1.3" />
      <circle cx="11" cy="10.5" r="1.3" />
    </svg>
  );
}

export function teamToolIcon(toolName: string, argumentsJson?: string, resultJson?: string): ReactNode {
  if (toolName === "team_propose" || toolName === "team_add_member" || toolName === "team_remove_member") {
    return <TeamIcon />;
  }
  if (toolName === "team_task") return <TeamTaskToolIcon />;
  if (toolName === "team_post") {
    const args = parseObj(argumentsJson);
    const data = objField(parseObj(resultJson), "data");
    const message = objField(data, "message");
    const channel = strField(message, "channel") || strField(args, "channel");
    return channel === "direct" ? <TeamDirectToolIcon /> : <TeamMessageToolIcon />;
  }
  if (toolName === "team_read") return <TeamReadToolIcon />;
  if (toolName === "team_wait") return <HistoryIcon />;
  if (toolName === "team_integrate") return <GitBranchIcon />;
  return <TeamIcon />;
}

// Human-readable single-line summaries ---------------------------------------

const TASK_OP_VERBS: Readonly<Record<string, { running: string; done: string; base: string }>> = {
  create: { get running() { return t("正在新建任务"); }, get done() { return t("已新建任务"); }, get base() { return t("新建任务"); } },
  update: { get running() { return t("正在更新任务"); }, get done() { return t("已更新任务"); }, get base() { return t("更新任务"); } },
  assign: { get running() { return t("正在指派任务"); }, get done() { return t("已指派任务"); }, get base() { return t("指派任务"); } },
  claim: { get running() { return t("正在领取任务"); }, get done() { return t("已领取任务"); }, get base() { return t("领取任务"); } },
  submit: { get running() { return t("正在提交任务"); }, get done() { return t("已提交验收"); }, get base() { return t("提交任务"); } },
  accept: { get running() { return t("正在通过验收"); }, get done() { return t("已通过验收"); }, get base() { return t("通过验收"); } },
  reject: { get running() { return t("正在退回任务"); }, get done() { return t("已退回任务"); }, get base() { return t("退回任务"); } },
  release: { get running() { return t("正在释放任务"); }, get done() { return t("已释放任务"); }, get base() { return t("释放任务"); } },
  reopen: { get running() { return t("正在重新打开任务"); }, get done() { return t("已重新打开任务"); }, get base() { return t("重新打开任务"); } },
  cancel: { get running() { return t("正在取消任务"); }, get done() { return t("已取消任务"); }, get base() { return t("取消任务"); } },
};

function nonTerminalPrefix(status: Item["status"]): string {
  return ({ failed: t("失败"), declined: t("已拒绝"), canceled: t("已取消"), in_progress: t("运行中"), completed: t("成功") } as const)[status];
}

export function teamToolSummary(toolCall: ToolCall, status: Item["status"]): string {
  const args = parseObj(toolCall.argumentsJson);
  const result = parseObj(toolCall.resultJson);
  const data = objField(result, "data");
  const running = status === "in_progress";
  const completed = status === "completed" && result.outcome !== "error";

  if (isTeamReconciliationGate(result)) {
    return t("未执行：与尚未确认的操作冲突 {{teamBaseName}}", { teamBaseName: teamBaseName(toolCall.toolName) });
  }

  switch (toolCall.toolName) {
    case "team_propose": {
      const team = objField(data, "team");
      const teamMembers = arrField(team, "members");
      const proposedMembers = arrField(args, "members");
      const count = teamMembers.length || proposedMembers.length;
      if (running) return count > 0 ? t("正在提议团队编制 · {{count}} 名成员", { count }) : t("正在提议团队编制");
      if (!completed) return t("{{nonTerminalPrefix}} 组建团队", { nonTerminalPrefix: nonTerminalPrefix(status) });
      if (strField(result, "code") === "team_proposal_declined") return t("已取消组建团队");
      return count > 0 ? t("已组建团队 · {{count}} 名成员", { count }) : t("已组建团队");
    }

    case "team_task": {
      const op = strField(args, "op");
      const task = objField(data, "task");
      const title = compactLine(strField(task, "title") || strField(args, "title") || strField(args, "key"), 44);
      const owner = strField(args, "owner") || strField(task, "owner");
      const verbEntry = TASK_OP_VERBS[op] ?? { running: t("正在更新任务"), done: t("已更新任务"), base: t("更新任务") };
      let verb = running ? verbEntry.running : verbEntry.done;
      if (!running && completed && op === "submit" && strField(task, "status") === "done") {
        verb = t("已完成任务");
      }
      if (!running && !completed) {
        const failed = t("{{status}} {{action}}", { status: nonTerminalPrefix(status), action: verbEntry.base });
        return title ? `${failed} · ${title}` : failed;
      }
      const assignSuffix = op === "assign" && owner ? ` → @${owner}` : "";
      return title ? `${verb} · ${title}${assignSuffix}` : `${verb}${assignSuffix}`;
    }

    case "team_post": {
      const message = objField(data, "message");
      const channel = strField(message, "channel") || strField(args, "channel") || "board";
      const toAll = message.toAll === true;
      const rawRecipients = arrField(message, "recipients").length > 0
        ? arrField(message, "recipients")
        : arrField(args, "to");
      const recipients = rawRecipients.filter((entry): entry is string => typeof entry === "string");
      const target = formatRecipients(recipients, toAll);
      const preview = compactLine(strField(message, "content") || strField(args, "text"), 34);
      const isDirect = channel === "direct";
      if (!running && !completed) {
        const action = isDirect ? t("私聊 {{target}}", { target }) : t("发送看板消息 · {{target}}", { target });
        return t("{{status}} {{action}}", { status: nonTerminalPrefix(status), action });
      }
      const head = isDirect
        ? `${running ? t("正在私聊") : t("已私聊")} ${target}`
        : `${running ? t("正在发送看板消息") : t("已发送看板消息")} · ${target}`;
      return preview ? `${head} · ${preview}` : head;
    }

    case "team_read": {
      const kind = strField(args, "kind");
      const id = strField(args, "id");
      if (kind === "tasks") {
        const list = arrField(data, "tasks");
        if (running) return t("正在查看任务板");
        if (!completed) return t("{{nonTerminalPrefix}} 查看任务板", { nonTerminalPrefix: nonTerminalPrefix(status) });
        return list.length > 0 ? t("已查看任务板（{{count}} 项任务）", { count: list.length }) : t("已查看任务板");
      }
      if (kind === "task") {
        const task = objField(data, "task");
        const label = compactLine(strField(task, "title") || id, 40);
        if (running) return label ? t("正在查看任务 · {{label}}", { label }) : t("正在查看任务");
        if (!completed) return t("{{nonTerminalPrefix}} 查看任务{{value}}", { nonTerminalPrefix: nonTerminalPrefix(status), value: label ? ` · ${label}` : "" });
        return label ? t("已查看任务 · {{label}}", { label }) : t("已查看任务");
      }
      if (kind === "messages") {
        const page = objField(data, "messages");
        const list = arrField(page, "messages");
        if (running) return t("正在查看团队消息");
        if (!completed) return t("{{nonTerminalPrefix}} 查看团队消息", { nonTerminalPrefix: nonTerminalPrefix(status) });
        return t("已查看团队消息（{{value}}）", { value: list.length > 0 ? t("{{count}} 条", { count: list.length }) : t("无新消息") });
      }
      if (kind === "message") {
        if (running) return t("正在查看消息详情");
        if (!completed) return t("{{nonTerminalPrefix}} 查看消息详情", { nonTerminalPrefix: nonTerminalPrefix(status) });
        return t("已查看消息详情");
      }
      if (kind === "member") {
        const member = objField(data, "member");
        const name = strField(member, "name") || id;
        if (running) return name ? t("正在查看成员状态 · @{{name}}", { name }) : t("正在查看成员状态");
        if (!completed) return t("{{nonTerminalPrefix}} 查看成员状态{{value}}", { nonTerminalPrefix: nonTerminalPrefix(status), value: name ? ` · @${name}` : "" });
        return name ? t("已查看成员状态 · @{{name}}", { name }) : t("已查看成员状态");
      }
      return running ? t("正在查看团队状态") : completed ? t("已查看团队状态") : t("{{nonTerminalPrefix}} 查看团队状态", { nonTerminalPrefix: nonTerminalPrefix(status) });
    }

    case "team_wait": {
      const memberList = arrField(args, "members").filter((entry): entry is string => typeof entry === "string");
      const taskList = arrField(args, "tasks").filter((entry): entry is string => typeof entry === "string");
      let targetDesc = t("团队进展");
      if (memberList.length === 1) targetDesc = `@${memberList[0]}`;
      else if (memberList.length === 2) targetDesc = t("@{{memberList}}、@{{memberList2}}", { memberList: memberList[0], memberList2: memberList[1] });
      else if (memberList.length > 2) targetDesc = t("@{{memberList}} 等 {{count}} 人", { memberList: memberList[0], count: memberList.length });
      else if (taskList.length === 1) targetDesc = t("任务 {{taskList}}", { taskList: taskList[0] });
      else if (taskList.length > 1) targetDesc = t("{{count}} 项任务", { count: taskList.length });

      if (running) {
        return memberList.length > 0 || taskList.length > 0
          ? t("正在等待 {{targetDesc}} 完成", { targetDesc })
          : t("正在等待团队进展");
      }
      if (!completed) return t("{{nonTerminalPrefix}} 等待团队进展", { nonTerminalPrefix: nonTerminalPrefix(status) });
      const reason = strField(data, "waitReason") || strField(data, "wait_reason");
      const reasonLabel = reason === "message"
        ? t("收到新消息")
        : reason === "targets_ready"
          ? t("已就绪")
          : reason === "user_input"
            ? t("收到你的消息")
            : reason === "timeout"
              ? t("已超时")
              : "";
      const anyProgress = memberList.length === 0 && taskList.length === 0;
      if (reasonLabel) return `${anyProgress ? t("等待团队进展") : t("等待 {{targetDesc}}", { targetDesc })} · ${reasonLabel}`;
      return anyProgress ? t("已等待团队进展") : t("已等待 {{targetDesc}}", { targetDesc });
    }

    case "team_add_member": {
      const member = objField(data, "member");
      const name = strField(member, "name") || strField(args, "name");
      const role = strField(member, "role") || strField(args, "role");
      const roleLabel = role ? (MEMBER_ROLE_LABELS[role] ?? role) : "";
      if (running) return name ? t("正在添加成员 · @{{name}}", { name }) : t("正在添加成员");
      if (!completed) return t("{{nonTerminalPrefix}} 添加成员{{value}}", { nonTerminalPrefix: nonTerminalPrefix(status), value: name ? ` · @${name}` : "" });
      return name ? t("已添加成员 · @{{name}}{{value}}", { name, value: roleLabel ? t("（{{roleLabel}}）", { roleLabel }) : "" }) : t("已添加成员");
    }

    case "team_remove_member": {
      const name = strField(args, "name");
      const discard = args.discardChanges === true || args.discard_changes === true;
      if (running) return name ? t("正在移除成员 · @{{name}}", { name }) : t("正在移除成员");
      if (!completed) return t("{{nonTerminalPrefix}} 移除成员{{value}}", { nonTerminalPrefix: nonTerminalPrefix(status), value: name ? ` · @${name}` : "" });
      return name
        ? t("已移除成员 · @{{name}}{{value}}", { name, value: discard ? t("（放弃未整合变更）") : "" })
        : t("已移除成员");
    }

    case "team_integrate": {
      const memberName = strField(args, "member");
      const taskKey = strField(args, "task");
      const target = memberName ? `@${memberName}` : taskKey ? t("任务 {{taskKey}}", { taskKey }) : t("成员");
      const changedFiles = toolFilePaths(toolCall).length || arrField(data, "files").length || arrField(args, "paths").length;
      if (running) return t("正在整合 {{target}} 的变更", { target });
      if (!completed) return t("{{nonTerminalPrefix}} 整合 {{target}} 的变更", { nonTerminalPrefix: nonTerminalPrefix(status), target });
      return changedFiles > 0 ? t("已整合 {{target}} 的变更（{{count}} 个文件）", { target, count: changedFiles }) : t("已整合 {{target}} 的变更", { target });
    }

    default:
      return running ? t("正在运行 {{toolName}}", { toolName: toolCall.toolName }) : t("已运行 {{toolName}}", { toolName: toolCall.toolName });
  }
}

function teamBaseName(toolName: string): string {
  const map: Record<string, string> = {
    team_propose: t("组建团队"),
    team_add_member: t("添加成员"),
    team_remove_member: t("移除成员"),
    team_task: t("更新任务"),
    team_post: t("发送团队消息"),
    team_read: t("查看团队状态"),
    team_wait: t("等待团队进展"),
    team_integrate: t("整合变更"),
  };
  return map[toolName] ?? toolName;
}

// Team Tool Item Renderer ----------------------------------------------------

export function TeamToolItem({
  item,
  toolCall,
  details,
}: {
  item: Item;
  toolCall: ToolCall;
  details: { open: boolean; mounted: boolean; onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => void };
}) {
  const args = parseObj(toolCall.argumentsJson);
  const result = parseObj(toolCall.resultJson);
  const data = objField(result, "data");
  const isError = isTeamToolError(item, toolCall, result);
  const icon = teamToolIcon(toolCall.toolName, toolCall.argumentsJson, toolCall.resultJson);
  const summaryText = teamToolSummary(toolCall, item.status);

  // Special waiting card for team_propose while awaiting user roster confirmation
  if (toolCall.toolName === "team_propose" && item.status === "in_progress") {
    return (
      <div className="tool-item tool-item--user-input tool-item--user-input-waiting">
        <div className="tool-user-input-header">
          <span className="tool-icon tool-icon--team-accent" aria-hidden="true">{icon}</span>
          <span className="tool-user-input-title">{summaryText}</span>
        </div>
        <div className="tool-user-input-waiting-row">
          <span className="tool-waiting-dots" aria-hidden="true"><TeamWaitingDots /></span>
          <span className="tool-waiting-text">{t("正在等待你确认团队编制")}</span>
        </div>
      </div>
    );
  }

  const body = isError
    ? <p className="tool-summary--error">{formatTeamError(result, item.status)}</p>
    : renderTeamToolBody(toolCall.toolName, args, result, data);

  // Static single-line rendering when there is no meaningful secondary content
  if (!body) {
    return (
      <div className="tool-item tool-item--read-done">
        <span className="tool-icon" aria-hidden="true">{icon}</span>
        <span>{summaryText}</span>
      </div>
    );
  }

  return (
    <details className="tool-item tool-item--team" open={details.open} onToggle={details.onToggle}>
      <summary>
        <span className="tool-icon" aria-hidden="true">{icon}</span>
        <span>{summaryText}</span>
      </summary>
      {details.mounted && <div className="tool-body tool-team-body">{body}</div>}
    </details>
  );
}

function renderTeamToolBody(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  data: Record<string, unknown>,
): ReactNode {
  if (toolName === "team_read" || toolName === "team_wait") {
    return null;
  }

  if (toolName === "team_propose") {
    if (strField(result, "code") === "team_proposal_declined") return null;
    const team = objField(data, "team");
    const objective = strField(team, "objective") || strField(args, "objective");
    const rawMembers = arrField(team, "members").length > 0 ? arrField(team, "members") : arrField(args, "members");
    const memberEntries = rawMembers
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => ({
        name: strField(entry, "name"),
        role: strField(entry, "role") || "worker",
        worktree: strField(entry, "workspaceMode") === "worktree" || strField(entry, "workspace") === "worktree",
      }))
      .filter((entry) => Boolean(entry.name));
    const taskCount = arrField(team, "tasks").length || arrField(args, "tasks").length;
    if (!objective && memberEntries.length === 0) return null;

    return (
      <>
        {objective && <p className="tool-team-objective">{objective}</p>}
        {(memberEntries.length > 0 || taskCount > 0) && (
          <div className="tool-team-chips">
            {memberEntries.map((entry) => (
              <span key={entry.name} className={memberRolePillClass(entry.role)}>
                <span>{entry.name}</span>
                <span>· {MEMBER_ROLE_LABELS[entry.role] ?? entry.role}</span>
                {entry.worktree && <GitBranchIcon width={10} height={10} />}
              </span>
            ))}
            {taskCount > 0 && <span className="tool-team-chip">{t("{{count}} 项初始任务", { count: taskCount })}</span>}
          </div>
        )}
      </>
    );
  }

  if (toolName === "team_task") {
    const task = objField(data, "task");
    const key = strField(task, "key") || strField(args, "key");
    const status = strField(task, "status") as keyof typeof TASK_STATUS_LABELS | "";
    const statusText = status && TASK_STATUS_LABELS[status] ? TASK_STATUS_LABELS[status] : "";
    const owner = strField(task, "owner") || strField(args, "owner");
    const reviewer = strField(task, "reviewer") || strField(args, "reviewer");
    const milestone = strField(task, "milestone") || strField(args, "milestone");
    const evidenceCount = arrField(task, "evidence").length || arrField(args, "evidence").length;
    const note = strField(args, "note") || strField(task, "note") || strField(args, "description");
    const op = strField(args, "op");
    const hasRichDetails = Boolean(note || evidenceCount > 0 || milestone || (op === "create" && (owner || reviewer)));
    if (!hasRichDetails) return null;

    return (
      <>
        <div className="tool-team-meta">
          {key && <code className="tool-team-code">#{key}</code>}
          {statusText && <span>{statusText}</span>}
          {owner && <span>{t("· 负责人 @{{owner}}", { owner })}</span>}
          {reviewer && <span>{t("· 审查者 @{{reviewer}}", { reviewer })}</span>}
          {milestone && <span>· {milestone}</span>}
          {evidenceCount > 0 && <span>{t("· {{count}} 项证据", { count: evidenceCount })}</span>}
        </div>
        {note && <p className="tool-team-text">{note}</p>}
      </>
    );
  }

  if (toolName === "team_post") {
    const message = objField(data, "message");
    const content = strField(message, "content") || strField(args, "text");
    if (!content) return null;
    const channel = strField(message, "channel") || strField(args, "channel") || "board";
    const toAll = message.toAll === true;
    const rawRecipients = arrField(message, "recipients").length > 0
      ? arrField(message, "recipients")
      : arrField(args, "to");
    const recipients = rawRecipients.filter((entry): entry is string => typeof entry === "string");
    const target = formatRecipients(recipients, toAll);
    const taskKey = strField(message, "task") || strField(args, "task");

    return (
      <>
        <div className="tool-team-meta">
          <span className="tool-team-chip">{channel === "direct" ? t("私聊") : t("公开看板")}</span>
          <span>{t("发给 {{target}}", { target })}</span>
          {taskKey && <code className="tool-team-code">#{taskKey}</code>}
        </div>
        <p className="tool-team-text">{content}</p>
      </>
    );
  }

  if (toolName === "team_add_member") {
    const member = objField(data, "member");
    const brief = strField(member, "brief") || strField(args, "brief");
    const role = strField(member, "role") || strField(args, "role") || "worker";
    const worktree = strField(member, "workspaceMode") === "worktree" || strField(args, "workspace") === "worktree";
    if (!brief) return null;

    return (
      <>
        <div className="tool-team-meta">
          <span className={memberRolePillClass(role)}>{MEMBER_ROLE_LABELS[role] ?? role}</span>
          <span>{worktree ? t("独立 Worktree") : t("共享工作区")}</span>
        </div>
        <p className="tool-team-text">{brief}</p>
      </>
    );
  }

  if (toolName === "team_remove_member") {
    const reason = strField(args, "reason");
    if (!reason) return null;
    return <p className="tool-team-text">{reason}</p>;
  }

  return null;
}
