import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { ApprovalFileSystemAccess, ApprovalRequest, CommandApprovalRequest, Run } from "../../../shared/domain-contracts.js";
import { Button } from "./Button.js";
import { ToastContainer } from "./ToastContainer.js";
import { ToolTextView } from "./ToolTextView.js";
import { t } from "../../../shared/i18n/index.js";

export interface ApprovalComposerProps {
  run: Run;
  approval: ApprovalRequest;
  respondingApprovalIds?: ReadonlySet<string> | undefined;
  respondingKindByApprovalId?: Readonly<Record<string, "approve" | "reject">> | undefined;
  expiredApprovalIds?: ReadonlySet<string> | undefined;
  errorsByApprovalId?: Readonly<Record<string, string>> | undefined;
  onApprove: (approval: ApprovalRequest) => void;
  onReject: (approval: ApprovalRequest, feedback?: string) => void;
  /** Take focus when nothing else holds it, e.g. after replacing the message composer. */
  autoFocus?: boolean | undefined;
}

function ShieldIcon({ className = "" }: { className?: string }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

function AlertTriangleIcon({ className = "" }: { className?: string }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

function ChevronIcon({ className = "" }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

export function ApprovalComposer({
  run, approval, respondingApprovalIds,
  respondingKindByApprovalId, expiredApprovalIds, errorsByApprovalId,
  onApprove, onReject, autoFocus = false,
}: ApprovalComposerProps) {
  const cardRef = useRef<HTMLElement>(null);
  const [showFeedback, setShowFeedback] = useState(false);
  const [feedback, setFeedback] = useState("");
  const isExpired = Boolean(expiredApprovalIds?.has(approval.id));
  const localError = errorsByApprovalId?.[approval.id];
  const isResponding = Boolean(respondingApprovalIds && respondingApprovalIds.has(approval.id));
  const isApproving = isResponding && respondingKindByApprovalId?.[approval.id] === "approve";
  const isRejecting = isResponding && respondingKindByApprovalId?.[approval.id] === "reject";
  const isDangerous = approval.requiresHumanConfirmation === true;
  const canApprove = !isExpired && (run.allowedActions?.includes("approve") || Boolean(approval.reviewFallback) || isDangerous) && !isResponding;
  const canReject = !isExpired && (run.allowedActions?.includes("reject") || Boolean(approval.reviewFallback) || isDangerous) && !isResponding;
  const isUnsandboxed = (approval.kind === "command_execution" && approval.executionMode === "unsandboxed")
    || (approval.kind === "file_change" && approval.sandboxPermissions === "require_escalated");
  const warning = approvalWarning(approval);

  useEffect(() => {
    setFeedback("");
    setShowFeedback(false);
  }, [approval.id]);

  useEffect(() => {
    if (!autoFocus) return;
    const active = document.activeElement;
    // Never pull focus away from another input, the terminal or a dialog.
    if (!active || active === document.body) cardRef.current?.focus({ preventScroll: true });
  }, [approval.id, autoFocus]);

  // Shortcuts only act on the card that holds focus, so several pending
  // approvals can never be decided by one keystroke, and text editing keys
  // (Cmd+Backspace deletes to line start on macOS) keep working in inputs.
  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;
    if (target && (target.isContentEditable || target.closest("input, textarea, select"))) return;
    if (event.key === "Enter" && canApprove && !isDangerous) {
      event.preventDefault();
      onApprove(approval);
    } else if (event.key === "Backspace" && canReject) {
      event.preventDefault();
      onReject(approval, feedback.trim() || undefined);
    }
  }

  return (
    <article
      className={[
        "approval-card approval-composer",
        isExpired ? "approval-card--expired" : "",
        isUnsandboxed || isDangerous ? "approval-card--unsandboxed" : "",
        isDangerous ? "approval-card--danger" : "",
      ].filter(Boolean).join(" ")}
      aria-labelledby={`approval-${approval.id}`}
      ref={cardRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="approval-heading">
        <div className="approval-heading-left">
          <div className="approval-heading-icon" aria-hidden="true">
            {isUnsandboxed || isDangerous ? <AlertTriangleIcon /> : <ShieldIcon />}
          </div>
          <div className="approval-heading-text">
            <h3 id={`approval-${approval.id}`}>{isDangerous ? t("高危操作，需要你的确认") : approvalTitle(approval)}</h3>
          </div>
        </div>
        <span className="approval-heading-badge">
          {isExpired ? t("审批已失效") : approval.kind === "file_change" ? t("文件变更") : approval.kind === "browser_access" || (approval.kind === "external_tool" && approval.permissionProfile === "browser") ? t("浏览器") : approval.kind === "external_tool" ? t("MCP 工具") : approval.kind === "network_access" ? t("网络访问") : approval.kind === "permission_request" ? t("权限申请") : approval.kind === "command_execution" && approval.remoteTarget ? t("SSH 命令") : t("Shell 命令")}
        </span>
      </div>
      <div className="approval-body">
        {approval.reviewFallback && (
          <div className="approval-fallback-note" role="status">
            <AlertTriangleIcon className="approval-fallback-icon" />
            <span>{t("{{reviewFallback}} 可在此手动决定。", { reviewFallback: approval.reviewFallback })}</span>
          </div>
        )}
        {warning && <div className="approval-warning" role={isDangerous ? "alert" : "note"}>
          <AlertTriangleIcon className="approval-warning-icon" />
          <span>{warning}</span>
        </div>}
        <ApprovalContent approval={approval} />
      </div>
      {localError && (
        <ToastContainer
          toasts={[{
            id: `approval-composer-error-${localError}`,
            message: localError,
            type: "error",
            duration: 4000,
          }]}
        />
      )}
      {showFeedback && (
        <div className="approval-reject-drawer">
          <input
            type="text"
            className="approval-feedback-input"
            aria-label={t("拒绝原因（可选）")}
            placeholder={t("输入拒绝原因或替代要求，按 Enter 提交拒绝…")}
            maxLength={4000}
            disabled={!canReject}
            autoFocus
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={(event) => {
              // Enter that picks an input method candidate must not send the refusal.
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && canReject) {
                event.preventDefault();
                onReject(approval, feedback.trim() || undefined);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setShowFeedback(false);
              }
            }}
          />
        </div>
      )}
      <div className="approval-actions">
        <Button
          variant="ghost"
          size="small"
          className={`btn-approval-feedback${showFeedback ? " is-active" : ""}`}
          aria-expanded={showFeedback}
          disabled={!canReject}
          onClick={() => setShowFeedback((value) => !value)}
        >
          {t("附带拒绝原因")}
        </Button>
        <div className="approval-actions-buttons">
          <Button
            variant="secondary"
            size="medium"
            className="btn-approval-reject"
            title={t("拒绝 (Ctrl/Cmd + Backspace)")}
            disabled={!canReject}
            loading={isRejecting}
            onClick={() => onReject(approval, feedback.trim() || undefined)}
          >
            {t("拒绝")}
          </Button>
          <Button
            variant={isDangerous ? "danger" : "primary"}
            size="medium"
            className="btn-approval-approve"
            title={isDangerous ? undefined : t("批准 (Ctrl/Cmd + Enter)")}
            disabled={!canApprove}
            loading={isApproving}
            onClick={() => onApprove(approval)}
          >
            {isDangerous ? t("允许并执行") : t("批准")}
          </Button>
        </div>
      </div>
    </article>
  );
}

function approvalWarning(approval: ApprovalRequest): string | undefined {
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
  // Browser access and uploads always carry their own scope warning.
  if (approval.kind === "browser_access" || (approval.kind === "external_tool" && approval.permissionProfile === "browser")) {
    return approval.riskWarning;
  }
  return undefined;
}

function approvalTitle(approval: ApprovalRequest): string {
  const titles: Record<string, string> = {
    "Run shell command": t("批准命令执行"),
    "Run shell command with expanded sandbox permissions": t("批准命令所需权限"),
    "Run shell command without the macOS sandbox": t("批准命令在沙盒外执行"),
    "Run shell command without the Windows sandbox": t("批准命令在沙盒外执行"),
    "Write files without the sandbox": t("批准文件在沙盒外写入"),
    "Write files in the requested permission scope": t("批准文件写入"),
    "Allow additional permissions for this run": t("批准当前任务所需权限"),
    "Call an external MCP tool": t("批准外部工具调用"),
    "Download a public GitHub skill": t("批准下载 GitHub Skill"),
  };
  return titles[approval.summary] ?? approval.summary;
}

const browserToolLabels: Record<string, string> = {
  get browser_navigate() { return t("打开网页"); }, get browser_navigate_back() { return t("返回上一页"); }, get browser_click() { return t("点击"); },
  get browser_type() { return t("输入文字"); }, get browser_fill_form() { return t("填写表单"); }, get browser_select_option() { return t("选择选项"); },
  get browser_press_key() { return t("按键"); }, get browser_hover() { return t("悬停"); }, get browser_drag() { return t("拖动"); }, get browser_drop() { return t("放下"); },
  get browser_tabs() { return t("管理标签页"); }, get browser_handle_dialog() { return t("处理对话框"); }, get browser_resize() { return t("调整窗口"); },
  get browser_close() { return t("关闭页面"); }, get browser_file_upload() { return t("上传文件"); },
};

function browserToolLabel(toolName: string): string {
  return browserToolLabels[toolName.replace(/^mcp__browser__/, "")] ?? toolName;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="approval-detail-row"><dt>{label}</dt><dd>{children}</dd></div>;
}

function Directory({ cwd }: { cwd: string }) {
  return <DetailRow label={t("目录")}>{cwd === "." ? t("当前工作区") : cwd}</DetailRow>;
}

const accessLabels = { get read() { return t("读取"); }, get write() { return t("写入"); }, get execute() { return t("执行"); }, get deny() { return t("禁止访问"); } } as const;

function FilePermissions({ entries }: {
  entries: (Omit<ApprovalFileSystemAccess, "recursive"> & { recursive?: boolean })[];
}) {
  if (!entries.length) return null;
  return <DetailRow label={t("文件权限")}><ul className="approval-permissions">
    {entries.map((entry, index) => <li key={`${entry.access}:${entry.path}:${index}`}>
      {t("{{accessLabels}} {{path}}（{{value}}）", { accessLabels: accessLabels[entry.access], path: entry.path, value: entry.recursive === undefined ? t("子目录范围未记录") : entry.recursive ? t("包含子目录") : t("仅此路径") })}
    </li>)}
  </ul></DetailRow>;
}

function commandFilePermissions(approval: CommandApprovalRequest) {
  const entries: (Omit<ApprovalFileSystemAccess, "recursive"> & { recursive?: boolean })[] = [...(approval.additionalFileSystemAccess ?? [])];
  for (const [access, paths] of [
    ["read", approval.additionalReadAccess], ["write", approval.additionalWriteAccess],
    ["execute", approval.additionalExecutableAccess],
  ] as const) {
    for (const path of paths ?? []) {
      if (!entries.some((entry) => entry.path === path && entry.access === access)) entries.push({ path, access });
    }
  }
  return entries;
}

/** Everything a decision grants. Every place that offers approve must show it. */
export function ApprovalContent({ approval }: { approval: ApprovalRequest }) {
  if (approval.kind === "file_change") return <>
    <dl className="approval-details">
      <DetailRow label={t("批准范围")}>{approval.grantScope === "run" ? t("当前任务内写入这些文件不再询问") : t("仅本次文件操作")}</DetailRow>
      <FilePermissions entries={approval.additionalFileSystemAccess ?? []} />
    </dl>
    {approval.diffHash
      ? <ToolTextView key={approval.diffHash} sessionId={approval.sessionId} toolCallId={approval.toolCallId} field="diff" sha256={approval.diffHash} totalBytes={approval.diffBytes!} />
      : <pre className="diff-view">{approval.diff}</pre>}
  </>;

  if (approval.kind === "command_execution") return <>
    <pre className="approval-command" aria-label={t("完整命令")}>{approval.command}</pre>
    <dl className="approval-details">
      {approval.displayIntent?.trim() && <DetailRow label={t("模型说明")}>{approval.displayIntent.trim()}</DetailRow>}
      {approval.remoteTarget && <DetailRow label={t("SSH 目标")}>
        {approval.remoteTarget.name} · {approval.remoteTarget.username}@{approval.remoteTarget.host} · {approval.remoteTarget.port}
      </DetailRow>}
      <Directory cwd={approval.cwd} />
      <DetailRow label={t("执行方式")}>{approval.remoteTarget ? t("远端账号权限") : approval.executionMode === "unsandboxed" ? t("沙盒外执行") : approval.executionMode === "expanded_sandbox" ? t("沙盒内执行（已扩展权限）") : t("默认沙盒")}</DetailRow>
      <DetailRow label={t("批准范围")}>{approval.grantScope === "run" ? t("当前任务内后续命令沿用这些权限") : t("仅本次命令")}</DetailRow>
      {approval.networkEnabled && !approval.remoteTarget && approval.executionMode !== "unsandboxed" && <DetailRow label={t("网络权限")}>{t("允许访问网络，不限域名")}</DetailRow>}
      <FilePermissions entries={commandFilePermissions(approval)} />
      {approval.reason && <DetailRow label={t("申请原因")}>{approval.reason}</DetailRow>}
      {approval.escalationReason && <DetailRow label={t("升级原因")}>{approval.escalationReason}</DetailRow>}
    </dl>
    <details className="approval-execution-details">
      <summary>
        <ChevronIcon className="approval-details-chevron" />
        <span>{t("执行详情")}</span>
      </summary>
      <div className="approval-execution-details-body">
        {approval.remoteTarget
          ? <p>{t("连接后最多等待 {{timeoutSeconds}} 秒。停止或断线后，远端进程可能继续运行。", { timeoutSeconds: approval.timeoutSeconds })}</p>
          : <p>{t("单次工具调用观察上限：{{timeoutSeconds}} 秒。命令没有默认总运行期限。", { timeoutSeconds: approval.timeoutSeconds })}</p>}
        {!approval.networkEnabled && approval.executionMode !== "unsandboxed" && <p>{t("网络：不允许访问网络。")}</p>}
      </div>
    </details>
  </>;

  if (approval.kind === "permission_request") return <>
    {approval.command && <pre className="approval-command" aria-label={t("相关命令")}>{approval.command}</pre>}
    <dl className="approval-details">
      <DetailRow label={t("授权范围")}>{t("当前任务及其后续操作，任务结束后失效")}</DetailRow>
      {approval.cwd && <Directory cwd={approval.cwd} />}
      {approval.permissions.network && <DetailRow label={t("网络权限")}>{approval.permissions.network.enabled ? t("允许访问网络，不限域名") : t("不允许访问网络")}</DetailRow>}
      <FilePermissions entries={approval.permissions.fileSystem ?? []} />
      {approval.reason && <DetailRow label={t("申请原因")}>{approval.reason}</DetailRow>}
    </dl>
  </>;

  if (approval.kind === "browser_access") return <>
    <dl className="approval-details">
      <DetailRow label={t("授权范围")}>{t("当前会话的后续任务，直到你撤销")}</DetailRow>
      <DetailRow label={t("浏览器")}>{approval.profile === "user" ? t("你日常使用的 Google Chrome，包含其中所有已登录的账号") : t("Eidos 专用 Chrome，所有会话共用")}</DetailRow>
      <DetailRow label={t("首个操作")}>{browserToolLabel(approval.toolName)}</DetailRow>
    </dl>
    <pre className="approval-command" aria-label={t("操作参数")}>{JSON.stringify(approval.arguments, null, 2)}</pre>
  </>;

  if (approval.kind === "network_access") return <dl className="approval-details">
    <DetailRow label={t("目标", { context: "target" })}>{approval.target}</DetailRow>
    <DetailRow label={t("允许访问的主机")}>{approval.hosts.join(t("、"))}</DetailRow>
    <DetailRow label={t("工具")}>{approval.toolName}</DetailRow>
    <DetailRow label={t("批准范围")}>{approval.grantScope === "run" ? t("当前任务内读取此主机的网页不再询问") : t("仅本次网络操作")}</DetailRow>
  </dl>;

  return <>
    <dl className="approval-details">
      <DetailRow label={t("工具")}>{approval.toolName}</DetailRow>
      <DetailRow label={t("来源")}>{approval.provenance.serverId ?? approval.provenance.sourceId}</DetailRow>
      {approval.provenance.pluginId && <DetailRow label={t("插件")}>{approval.provenance.pluginId}</DetailRow>}
      <DetailRow label={t("权限配置")}>{approval.permissionProfile === "workspace_read" ? t("工作区只读") : approval.permissionProfile === "browser" ? t("浏览器") : t("连接器")}</DetailRow>
      <DetailRow label={t("批准范围")}>{approval.grantScope === "run" ? t("当前任务内调用此工具不再询问") : t("仅本次工具调用")}</DetailRow>
    </dl>
    <pre className="approval-command" aria-label={t("工具参数")}>{JSON.stringify(approval.arguments, null, 2)}</pre>
    <details className="approval-execution-details">
      <summary>
        <ChevronIcon className="approval-details-chevron" />
        <span>{t("执行详情")}</span>
      </summary>
      <div className="approval-execution-details-body">
        <p>{t("工具超时：{{timeoutSeconds}} 秒。", { timeoutSeconds: approval.timeoutSeconds })}</p>
        {approval.envNames.length > 0 && <p>{t("环境变量名称：{{envNames}}", { envNames: approval.envNames.join(t("、")) })}</p>}
      </div>
    </details>
  </>;
}
