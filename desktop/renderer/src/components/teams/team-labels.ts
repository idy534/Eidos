import type { TeamMemberView, TeamTaskView } from "../../../../shared/teams.js";
import { t } from "../../../../shared/i18n/index.js";

export const MEMBER_ROLE_LABELS: Readonly<Record<string, string>> = {
  get default() { return t("通用"); },
  get explorer() { return t("调查"); },
  get worker() { return t("工作"); },
  get verifier() { return t("核查"); },
};

export const TASK_STATUS_LABELS: Record<TeamTaskView["status"], string> = {
  get open() { return t("待领取"); }, get in_progress() { return t("进行中"); }, get in_review() { return t("待审查"); }, get done() { return t("已完成"); }, get canceled() { return t("已取消"); },
};

export const TEAM_STATUS_LABELS = { get active() { return t("运行中"); }, get paused() { return t("已暂停"); }, get dissolving() { return t("正在解散"); }, get dissolved() { return t("已解散"); } } as const;

export const ACTIVE_RUN = new Set(["queued", "running", "waiting_approval", "waiting_input", "waiting_agents", "finalizing"]);

export function formatCompactTokens(total: number, incomplete: boolean): string | undefined {
  if (total === 0 && !incomplete) return undefined;
  const value = total < 1000
    ? String(total)
    : total < 1_000_000
      ? `${(total / 1000).toFixed(total < 10_000 ? 1 : 0)}k`
      : `${(total / 1_000_000).toFixed(1)}M`;
  return `${incomplete ? "≥" : ""}${value}`;
}

export function formatTokens(total: number, incomplete: boolean): string | undefined {
  const compact = formatCompactTokens(total, incomplete);
  return compact ? `${compact} tokens` : undefined;
}

export function memberRolePillClass(role: string): string {
  if (role === "worker") return "agent-role-pill agent-role-pill--worker";
  if (role === "explorer") return "agent-role-pill agent-role-pill--explorer";
  if (role === "verifier") return "agent-role-pill team-role-pill--verifier";
  return "agent-role-pill agent-role-pill--default";
}

export function memberStatusDotClass(member: TeamMemberView): string {
  if (member.status === "removed") return "agent-status-dot agent-status-dot--stopped";
  if (member.runStatus && ACTIVE_RUN.has(member.runStatus)) return `agent-status-dot agent-status-dot--${member.runStatus}`;
  return "agent-status-dot team-dot--idle";
}
