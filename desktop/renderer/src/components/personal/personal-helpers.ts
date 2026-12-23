import type { ApprovalRequest } from "../../../../shared/domain-contracts.js";
import type { PersonalApproval, PersonalAttachment, PersonalEntry, PersonalWork } from "../../../../shared/personal.js";
import { t, msg, type MessageKey } from "../../../../shared/i18n/index.js";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"]);

export const PERSONAL_STATUS_LABELS: Record<string, string> = {
  get running() { return t("进行中"); },
  get queued() { return t("排队中"); },
  get waiting_input() { return t("需要回答"); },
  get waiting_approval() { return t("需要审批"); },
  get finalizing() { return t("收尾中"); },
  get succeeded() { return t("已有结果"); },
  get interrupted() { return t("已中断"); },
  get canceled() { return t("已停止"); },
  get stopped() { return t("已停止"); },
  get failed() { return t("失败"); },
  get waiting_agents() { return t("等待协作"); },
  get new() { return t("准备中"); },
};

export const PERSONAL_ACCESS_LABELS = {
  get manual() { return t("请求审批"); },
  get auto_review() { return t("替我审批"); },
  get full_access() { return t("完全访问"); },
} as const;

export function personalWorkStatusLabel(work: PersonalWork): string {
  if (work.needsCheck) return t("需要核对");
  if (work.pendingInput) return t("需要回答");
  if (work.completed) return t("已完成");
  return PERSONAL_STATUS_LABELS[work.status] ?? work.status;
}

export function personalWorkTitle(work: PersonalWork): string {
  return [work.title, work.project, work.worktree ? t("工作树") : null].filter(Boolean).join(" · ");
}

export function isImageFileName(pathOrName: string | null | undefined): boolean {
  if (!pathOrName) return false;
  const clean = pathOrName.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}

export function isImageAttachment(attachment: PersonalAttachment): boolean {
  if (attachment.kind === "image") return true;
  if (attachment.mimeType?.toLowerCase().startsWith("image/")) return true;
  return isImageFileName(attachment.path ?? attachment.label);
}

export function fileExtensionLabel(pathOrName: string): string {
  const dot = pathOrName.lastIndexOf(".");
  if (dot < 0) return "FILE";
  const ext = pathOrName.slice(dot + 1).trim().toUpperCase();
  return ext.slice(0, 6) || "FILE";
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeEpochMs(ts: number): number {
  return ts > 0 && ts < 1e11 ? ts * 1000 : ts;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function formatChatTimestamp(timestamp: number, nowMs = Date.now()): string {
  if (!timestamp || timestamp < 1_000_000_000) return "";
  const ms = normalizeEpochMs(timestamp);
  const date = new Date(ms);
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (dayDiff === 0) return t("今天 {{hh}}:{{mm}}", { hh, mm });
  if (dayDiff === 1) return t("昨天 {{hh}}:{{mm}}", { hh, mm });
  if (date.getFullYear() === now.getFullYear()) {
    return t("{{month}}月{{date}}日 {{hh}}:{{mm}}", { month: date.getMonth() + 1, date: date.getDate(), hh, mm });
  }
  return t("{{fullYear}}年{{month}}月{{date}}日 {{hh}}:{{mm}}", { fullYear: date.getFullYear(), month: date.getMonth() + 1, date: date.getDate(), hh, mm });
}

export function formatRelativeTime(timestamp: number, nowMs = Date.now()): string {
  if (!timestamp || timestamp < 1_000_000_000) return "";
  const ms = normalizeEpochMs(timestamp);
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return t("刚刚");
  if (diffSec < 3600) return t("{{diffSec}} 分钟前", { diffSec: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("{{diffSec}} 小时前", { diffSec: Math.floor(diffSec / 3600) });
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return t("{{days}} 天前", { days });
  const date = new Date(ms);
  return t("{{month}}月{{date}}日", { month: date.getMonth() + 1, date: date.getDate() });
}

export type ActivityDateBucket = "today" | "yesterday" | "earlier";

export const ACTIVITY_DATE_BUCKETS: readonly { bucket: ActivityDateBucket; label: MessageKey }[] = [
  { bucket: "today", label: msg("今天") },
  { bucket: "yesterday", label: msg("昨天") },
  { bucket: "earlier", label: msg("更早") },
];

export function activityDateBucket(timestamp: number, nowMs = Date.now()): ActivityDateBucket {
  if (!timestamp || timestamp < 1_000_000_000) return "today";
  const ms = normalizeEpochMs(timestamp);
  const dayDiff = Math.round((startOfDay(new Date(nowMs)) - startOfDay(new Date(ms))) / 86_400_000);
  if (dayDiff <= 0) return "today";
  if (dayDiff === 1) return "yesterday";
  return "earlier";
}

export function shouldShowTimeDivider(prev: PersonalEntry | undefined, current: PersonalEntry): boolean {
  if (!current.createdAt || current.createdAt < 1_000_000_000) return false;
  if (!prev || !prev.createdAt || prev.createdAt < 1_000_000_000) return true;
  const prevMs = normalizeEpochMs(prev.createdAt);
  const curMs = normalizeEpochMs(current.createdAt);
  return curMs - prevMs >= 10 * 60 * 1000;
}

/**
 * The work a live request belongs to. A helper asks from its own session and run, so the saved row,
 * which Runtime links to the work that started the helper, decides first.
 */
export function workForApproval(
  request: ApprovalRequest,
  works: readonly PersonalWork[],
  saved: readonly PersonalApproval[],
): PersonalWork | undefined {
  const workId = saved.find((row) => row.id === request.id)?.workId;
  return works.find((work) => work.id === workId)
    ?? works.find((work) => work.sessionId === request.sessionId)
    ?? works.find((work) => work.runId === request.runId);
}

const APPROVAL_TITLES: Record<string, string> = {
  get "Run shell command"() { return t("批准命令执行"); },
  get "Run shell command with expanded sandbox permissions"() { return t("批准命令所需权限"); },
  get "Run shell command without the macOS sandbox"() { return t("批准命令在沙盒外执行"); },
  get "Run shell command without the Windows sandbox"() { return t("批准命令在沙盒外执行"); },
  get "Write files without the sandbox"() { return t("批准文件在沙盒外写入"); },
  get "Write files in the requested permission scope"() { return t("批准文件写入"); },
  get "Allow additional permissions for this run"() { return t("批准当前任务所需权限"); },
  get "Call an external MCP tool"() { return t("批准外部工具调用"); },
  get "Download a public GitHub skill"() { return t("批准下载 GitHub Skill"); },
};

export function personalApprovalTitle(approval: ApprovalRequest): string {
  if (approval.requiresHumanConfirmation) return t("高危操作，需要你的确认");
  return APPROVAL_TITLES[approval.summary] ?? approval.summary;
}

export function personalApprovalKindLabel(kind: string, approval?: ApprovalRequest): string {
  if (kind === "file_change") return t("文件变更");
  if (kind === "browser_access" || (kind === "external_tool" && approval?.kind === "external_tool" && approval.permissionProfile === "browser")) {
    return t("浏览器");
  }
  if (kind === "external_tool") return t("MCP 工具");
  if (kind === "network_access") return t("网络访问");
  if (kind === "permission_request") return t("权限申请");
  if (kind === "command_execution" && approval?.kind === "command_execution" && approval.remoteTarget) {
    return t("SSH 命令");
  }
  if (kind === "command_execution") return t("Shell 命令");
  return t("执行授权");
}

export function personalApprovalWarning(approval: ApprovalRequest): string | undefined {
  if (approval.kind === "command_execution") {
    if (approval.remoteTarget) return approval.riskWarning;
    if (approval.executionMode === "unsandboxed") return t("命令将在沙盒外执行，可访问外部文件和网络。");
    if (approval.requiresHumanConfirmation) return t("命令将访问受保护路径，请确认执行范围。");
  }
  if (approval.kind === "file_change") {
    if (approval.sandboxPermissions === "require_escalated") return t("文件将在沙盒外写入，请确认变更范围。");
    if (approval.requiresHumanConfirmation) return t("此操作将修改受保护文件，请确认变更范围。");
  }
  if (approval.requiresHumanConfirmation) return t("此请求将开放受保护路径，请确认权限范围。");
  if (approval.kind === "browser_access" || (approval.kind === "external_tool" && approval.permissionProfile === "browser")) {
    return approval.riskWarning;
  }
  return undefined;
}

export function personalApprovalHistoryStatus(status: string): { label: string; tone: "success" | "danger" | "warning" | "neutral" } {
  switch (status) {
    case "approved":
      return { label: t("已允许"), tone: "success" };
    case "rejected":
      return { label: t("已拒绝"), tone: "danger" };
    case "pending":
      return { label: t("待批准"), tone: "warning" };
    case "canceled":
      return { label: t("已取消"), tone: "neutral" };
    case "invalidated":
      return { label: t("已失效"), tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}

export type ActivityTone = "amber" | "sky" | "violet" | "green" | "neutral";

export function activityVisualTone(work: PersonalWork): ActivityTone {
  if (work.needsCheck || work.status === "waiting_approval" || work.status === "waiting_input") return "amber";
  if (["running", "queued", "finalizing", "waiting_agents"].includes(work.status)) return "sky";
  if (work.completed) return "green";
  if (work.files.length > 0) return "violet";
  return "neutral";
}
