import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { AutomationSummary } from "../../../../shared/automation.js";
import type { ApprovalRequest } from "../../../../shared/domain-contracts.js";
import type { PersonalApproval, PersonalEntry, PersonalFile, PersonalWork } from "../../../../shared/personal.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "../../app/useApprovalController.js";
import { active, needsDecision } from "../../app/usePersonal.js";
import { usePersonalActivities } from "./usePersonalActivities.js";
import { ApprovalDetailSnippet, approvalScopeText } from "./PersonalDecisionBubble.js";
import { pathBasename } from "../../platform.js";
import { Button } from "../Button.js";
import { EmptyState } from "../EmptyState.js";
import { ImageLightbox } from "../ImageLightbox.js";
import { CheckmarkIcon, CloseIcon, EditIcon, TrashIcon } from "../MenuIcons.js";
import { MemorySettingsIcon } from "../settings/SettingsIcons.js";
import { StatusBadge } from "../StatusBadge.js";
import { WorkspaceFileIcon } from "../WorkspaceFileIcon.js";
import {
  ActivityIcon,
  CheckCircleIcon,
  ChevronRightTinyIcon,
  ClockIcon,
  CompanionOrb,
  FileTextIcon,
  GlobeIcon,
  KeyIcon,
  ListChecksIcon,
  ListFilterIcon,
  ShieldIcon,
  SparkIcon,
  TerminalIcon,
} from "./PersonalIcons.js";
import {
  activityDateBucket,
  activityVisualTone,
  fileExtensionLabel,
  formatBytesCompact,
  formatRelativeTime,
  isImageFileName,
  personalApprovalHistoryStatus,
  personalApprovalKindLabel,
  personalApprovalTitle,
  personalApprovalWarning,
  personalWorkStatusLabel,
  personalWorkTitle,
  type ActivityDateBucket,
} from "./personal-helpers.js";

export type PersonalDrawerTab = "activities" | "approvals" | "artifacts";
export type ActivityFilterKind = "all" | "running" | "attention" | "completed";

const FILTER_LABELS: Record<Exclude<ActivityFilterKind, "all">, string> = {
  running: "进行中",
  attention: "需要处理",
  completed: "已完成",
};

function ActivityTopicIcon({ work }: { work: PersonalWork }) {
  const tone = activityVisualTone(work);
  return (
    <span className={`personal-activity-icon personal-activity-icon--${tone}`} aria-hidden="true">
      {needsDecision(work) ? (
        <KeyIcon width={16} height={16} />
      ) : active(work) ? (
        <ActivityIcon width={16} height={16} />
      ) : work.completed ? (
        <CheckCircleIcon width={16} height={16} />
      ) : work.files.length > 0 ? (
        <FileTextIcon width={16} height={16} />
      ) : (
        <SparkIcon width={16} height={16} />
      )}
    </span>
  );
}

function ApprovalKindIcon({ kind }: { kind: string }) {
  const tone =
    kind === "command_execution"
      ? "amber"
      : kind === "browser_access" || kind === "network_access"
        ? "sky"
        : kind === "file_change"
          ? "violet"
          : "neutral";
  return (
    <span className={`personal-activity-icon personal-activity-icon--${tone}`} aria-hidden="true">
      {kind === "command_execution" ? (
        <TerminalIcon width={16} height={16} />
      ) : kind === "browser_access" || kind === "network_access" ? (
        <GlobeIcon width={16} height={16} />
      ) : kind === "file_change" ? (
        <FileTextIcon width={16} height={16} />
      ) : (
        <ShieldIcon width={16} height={16} />
      )}
    </span>
  );
}

function formatAutomationSchedule(item: AutomationSummary): string {
  const parts: string[] = [];
  if (item.status === "PAUSED") parts.push("已暂停");
  if (item.nextRunAt) {
    const dt = new Date(item.nextRunAt);
    const hh = String(dt.getHours()).padStart(2, "0");
    const mm = String(dt.getMinutes()).padStart(2, "0");
    parts.push(`下次 ${dt.getMonth() + 1}/${dt.getDate()} ${hh}:${mm}`);
  } else if (item.schedule?.expression) {
    parts.push(item.schedule.expression);
  }
  return parts.join(" · ") || "定时活动";
}

/** When an upcoming reminder or task runs: 今天 9:00, 明天 9:00, 12/24 9:00. */
export function formatUpcoming(iso: string, now = new Date()): string {
  const dt = new Date(iso);
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(dt) - day(now)) / 86_400_000);
  const date = days === 0 ? "今天" : days === 1 ? "明天" : `${dt.getMonth() + 1}/${dt.getDate()}`;
  return `${date} ${dt.getHours()}:${String(dt.getMinutes()).padStart(2, "0")}`;
}

/** The assistant's own reminders and recurring tasks, soonest first. */
export function upcomingAutomations(items: AutomationSummary[], works: PersonalWork[], limit = 5): AutomationSummary[] {
  const sessions = new Set(works.map((work) => work.sessionId));
  return items
    .filter((item) => item.status === "ACTIVE" && item.nextRunAt
      && (item.delivery === "message" || (item.createdFromSessionId && sessions.has(item.createdFromSessionId))))
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
    .slice(0, limit);
}

function DrawerArtifactRow({
  file,
  work,
  onOpenSession,
  onReply,
}: {
  file: PersonalFile;
  work: PersonalWork;
  onOpenSession: (sessionId: string, file?: PersonalFile) => void;
  onReply: (work: PersonalWork) => void;
}) {
  const label = file.title?.trim() || pathBasename(file.path);
  const ext = fileExtensionLabel(file.path);
  const size = formatBytesCompact(file.sizeBytes);
  const isImage = isImageFileName(file.path);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    return () => {
      if (lightboxUrl && typeof window.eidosRuntime?.releaseWorkspacePreview === "function") {
        void window.eidosRuntime.releaseWorkspacePreview(lightboxUrl).catch(() => {});
      }
    };
  }, [lightboxUrl]);

  const handleOpen = async () => {
    if (isImage && typeof window.eidosRuntime?.prepareWorkspacePreview === "function") {
      try {
        const url = await window.eidosRuntime.prepareWorkspacePreview(
          work.sessionId,
          file.path,
          file.version,
          file.executionRoot,
          work.projectId ?? undefined,
        );
        if (url) {
          setLightboxUrl(url);
          setLightboxOpen(true);
          return;
        }
      } catch {
        // Fall back to opening the session file
      }
    }
    onOpenSession(work.sessionId, file);
  };

  return (
    <>
      <div className="personal-activity-row personal-artifact-row">
        <button
          type="button"
          className="personal-activity-open"
          title={file.path}
          onClick={() => void handleOpen()}
        >
          <span className="personal-activity-icon personal-activity-icon--neutral" aria-hidden="true">
            <WorkspaceFileIcon name={file.path} size={18} />
          </span>
          <span className="personal-activity-body">
            <span className="personal-activity-title">{label}</span>
            <span className="personal-activity-desc">
              {[work.title, ext, size].filter(Boolean).join(" · ")}
            </span>
          </span>
        </button>
        <div className="personal-row-actions">
          <Button size="small" variant="ghost" onClick={() => onReply(work)}>
            补充
          </Button>
        </div>
      </div>
      {lightboxOpen && (
        <ImageLightbox
          images={[{ name: label, url: lightboxUrl ?? undefined }]}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  );
}

export function PersonalDrawer({
  open,
  activeTab,
  activityId,
  onActivityChange,
  onTabChange,
  onClose,
  displayName,
  onSaveName,
  works,
  entries,
  approvalHistory,
  approval,
  approvals,
  ready,
  hasExcerpt,
  stoppingRunIds,
  onOpenSession,
  onSupplement,
  onStopRun,
  onToggleCompleted,
  onOpenAutomation,
  onOpenMemory,
  canReset = false,
  resetting = false,
  onRequestReset,
}: {
  open: boolean;
  activeTab: PersonalDrawerTab;
  activityId: string | undefined;
  onActivityChange: (id: string | undefined) => void;
  onTabChange: (tab: PersonalDrawerTab) => void;
  onClose: () => void;
  displayName: string;
  onSaveName: (name: string) => void;
  works: PersonalWork[];
  entries: PersonalEntry[];
  approvalHistory: PersonalApproval[];
  approval: ApprovalControllerState;
  approvals: ApprovalControllerActions;
  ready: boolean;
  hasExcerpt: boolean;
  stoppingRunIds: ReadonlySet<string>;
  onOpenSession: (sessionId: string, file?: PersonalFile) => void;
  onSupplement: (work: PersonalWork) => void;
  onStopRun: (work: PersonalWork) => void;
  onToggleCompleted: (work: PersonalWork) => void;
  onOpenAutomation?: ((id: string) => void) | undefined;
  onOpenMemory?: (() => void) | undefined;
  canReset?: boolean;
  resetting?: boolean;
  onRequestReset?: (() => void) | undefined;
}) {
  const history = usePersonalActivities(open && ready && activeTab === "activities", works, activityId);
  const { detail } = history;
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(displayName);
  const [filterKind, setFilterKind] = useState<ActivityFilterKind>("all");
  const [showScheduled, setShowScheduled] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [automations, setAutomations] = useState<AutomationSummary[]>([]);
  const [loadingAutomations, setLoadingAutomations] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNameDraft(displayName);
  }, [displayName]);

  useEffect(() => {
    if (!filterMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        filterMenuRef.current &&
        !filterMenuRef.current.contains(target) &&
        filterBtnRef.current &&
        !filterBtnRef.current.contains(target)
      ) {
        setFilterMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setFilterMenuOpen(false);
        filterBtnRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [filterMenuOpen]);

  useEffect(() => {
    if (!open || !ready) return;
    if (typeof window.eidosRuntime?.automation !== "function") return;
    let live = true;
    setLoadingAutomations(true);
    void window.eidosRuntime
      .automation({ command: { mode: "view", scope: "all", limit: 20 } })
      .then((res) => {
        if (live) setAutomations(res.items ?? []);
      })
      .catch(() => {
        if (live) setAutomations([]);
      })
      .finally(() => {
        if (live) setLoadingAutomations(false);
      });
    return () => {
      live = false;
    };
    // A reminder set or changed in chat adds an entry, which refreshes the list.
  }, [open, showScheduled, ready, entries.length]);

  const workById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const upcoming = useMemo(() => upcomingAutomations(automations, works), [automations, works]);
  const workByRunId = useMemo(
    () => new Map(works.filter((w) => w.runId).map((w) => [w.runId!, w])),
    [works],
  );
  const runningCount = useMemo(() => works.filter((w) => active(w)).length, [works]);

  // Live pending approvals belonging to Personal works
  const pendingPersonalApprovals = useMemo(() => {
    const personalSessionIds = new Set(works.map((w) => w.sessionId));
    return approval.approvals
      .filter((req) => personalSessionIds.has(req.sessionId) || workByRunId.has(req.runId))
      .map((req) => ({
        request: req,
        work: workByRunId.get(req.runId) ?? works.find((w) => w.sessionId === req.sessionId),
      }));
  }, [approval.approvals, works, workByRunId]);

  const pendingRequestIds = useMemo(
    () => new Set(pendingPersonalApprovals.map((item) => item.request.id)),
    [pendingPersonalApprovals],
  );

  // Deduplicated persisted approval history (excluding live ones already shown at top)
  const historyRows = useMemo(
    () => approvalHistory.filter((row) => !(row.status === "pending" && pendingRequestIds.has(row.id))),
    [approvalHistory, pendingRequestIds],
  );

  // Filtered activities
  const filteredWorks = useMemo(() => {
    return history.list.items.flatMap((item) => {
      const work = workById.get(item.workId);
      if (!work || work.sessionId !== item.sessionId) return [];
      return [{
        ...work,
        title: item.title,
        runId: item.id,
        summary: item.summary ?? null,
        status: item.status,
        pendingInput: work.runId === item.id && Boolean(work.pendingInput),
        completed: item.status === "succeeded" && !item.needsCheck,
        needsCheck: item.needsCheck,
        updatedAt: item.createdAt,
        files: [],
      }];
    }).filter((w) => {
      if (filterKind === "running") return active(w) && !needsDecision(w);
      if (filterKind === "attention") return needsDecision(w);
      if (filterKind === "completed") return w.completed;
      return true;
    });
  }, [history.list, workById, filterKind]);

  const activeWorksByDate = useMemo(() => {
    const buckets: Record<ActivityDateBucket, PersonalWork[]> = { 今天: [], 昨天: [], 更早: [] };
    for (const w of filteredWorks) {
      buckets[activityDateBucket(w.updatedAt)].push(w);
    }
    return buckets;
  }, [filteredWorks]);

  // Deduplicated delivered artifacts across works and entries
  const deliveredArtifacts = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ file: PersonalFile; work: PersonalWork }> = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry?.workId || !entry.files?.length) continue;
      const w = workById.get(entry.workId);
      if (!w) continue;
      for (const file of entry.files) {
        const key = `${w.sessionId}:${file.path}:${file.version}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ file, work: w });
      }
    }
    for (const w of works) {
      for (const file of w.files) {
        const key = `${w.sessionId}:${file.path}:${file.version}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ file, work: w });
      }
    }
    return list;
  }, [entries, works, workById]);

  const isFiltered = filterKind !== "all" || showScheduled;

  if (!open) return null;

  const renderActivityRow = (w: PersonalWork) => {
    const statusLabel = personalWorkStatusLabel(w);
    const isWarn = needsDecision(w);
    const isRunning = active(w);
    const current = workByRunId.get(w.runId!);
    const secondaryText = [w.summary?.trim(), formatRelativeTime(w.updatedAt)].filter(Boolean).join(" · ");

    return (
      <div className="personal-activity-row" key={w.runId}>
        <button
          type="button"
          className="personal-activity-open"
          aria-label={`${personalWorkTitle(w)} ${statusLabel}`}
          title={w.title}
          onClick={() => onActivityChange(w.runId!)}
        >
          <ActivityTopicIcon work={w} />
          <span className="personal-activity-body">
            <span className="personal-activity-title">{w.title}</span>
            <span className="personal-activity-desc">
              <span
                className={
                  isWarn
                    ? "personal-activity-prefix personal-activity-prefix--warn"
                    : isRunning
                      ? "personal-activity-prefix personal-activity-prefix--run"
                      : "personal-activity-prefix"
                }
              >
                {statusLabel}
              </span>
              {secondaryText ? ` · ${secondaryText}` : ""}
            </span>
          </span>
        </button>
        {current && <div className="personal-row-actions">
          <Button size="small" variant="ghost" onClick={() => onSupplement(current)}>
            {hasExcerpt ? "带到这里" : "补充"}
          </Button>
          {isRunning && w.runId && (
            <Button
              size="small"
              variant="ghost"
              disabled={!ready || stoppingRunIds.has(w.runId)}
              onClick={() => onStopRun(current)}
            >
              {stoppingRunIds.has(w.runId) ? "正在停止" : "停止本轮"}
            </Button>
          )}
          {!isRunning && !isWarn && (
            <Button size="small" variant="ghost" onClick={() => onToggleCompleted(current)}>
              {current.completed ? "取消归档" : "归档"}
            </Button>
          )}
        </div>}
      </div>
    );
  };

  const renderPendingApprovalCard = (request: ApprovalRequest, work: PersonalWork | undefined) => {
    const isExpired = Boolean(approval.expiredApprovalIds?.has(request.id));
    const isResponding = Boolean(approval.respondingApprovalIds?.has(request.id));
    const isApproving = isResponding && approval.respondingKindByApprovalId?.[request.id] === "approve";
    const isRejecting = isResponding && approval.respondingKindByApprovalId?.[request.id] === "reject";
    const isDangerous = request.requiresHumanConfirmation === true;
    const warning = personalApprovalWarning(request);
    return (
      <div className="personal-approval-card personal-approval-card--pending" key={request.id}>
        <div className="personal-approval-top">
          <ApprovalKindIcon kind={request.kind} />
          <div className="personal-approval-body">
            <div className="personal-approval-head">
              <strong className="personal-approval-title">{personalApprovalTitle(request)}</strong>
              <StatusBadge tone={isDangerous ? "danger" : "warning"}>
                {personalApprovalKindLabel(request.kind, request)}
              </StatusBadge>
            </div>
            {work && (
              <button
                type="button"
                className="personal-approval-work-link"
                onClick={() => onOpenSession(work.sessionId)}
              >
                {personalWorkTitle(work)}
              </button>
            )}
            <ApprovalDetailSnippet approval={request} />
            {warning && <p>{warning}</p>}
            <div className="personal-approval-desc">{approvalScopeText(request)}</div>
            <div className="personal-approval-actions">
              <Button
                size="small"
                variant={isDangerous ? "danger" : "primary"}
                disabled={isExpired || isResponding}
                loading={isApproving}
                onClick={() => void approvals.approve(request)}
              >
                {isDangerous ? "允许并执行" : "批准"}
              </Button>
              <Button
                size="small"
                variant="secondary"
                disabled={isExpired || isResponding}
                loading={isRejecting}
                onClick={() => void approvals.reject(request)}
              >
                拒绝
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const tabs: Array<{ id: PersonalDrawerTab; label: string; icon: ReactNode; count?: number; warn?: boolean }> = [
    { id: "activities", label: "活动", icon: <ListChecksIcon width={13} height={13} /> },
    {
      id: "approvals",
      label: "审批",
      icon: <ShieldIcon width={13} height={13} />,
      count: pendingPersonalApprovals.length,
      warn: pendingPersonalApprovals.length > 0,
    },
    { id: "artifacts", label: "成果", icon: <FileTextIcon width={13} height={13} /> },
  ];

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + tabs.length) % tabs.length;
    const nextTab = tabs[next];
    if (!nextTab) return;
    onTabChange(nextTab.id);
    tabListRef.current?.querySelectorAll<HTMLButtonElement>("[role='tab']")[next]?.focus();
  };

  return (
    <>
      <div className="personal-scrim" aria-hidden="true" onClick={onClose} />
      <aside className="personal-drawer" aria-label="活动列表">
        <div className="personal-drawer-head">
          <button
            type="button"
            className="personal-capsule-btn personal-drawer-close"
            aria-label="收起活动"
            onClick={onClose}
          >
            <CloseIcon width={16} height={16} />
          </button>

          <div className="personal-drawer-hero">
            <div className="personal-drawer-avatar-wrap">
              <CompanionOrb
                size="lg"
                busy={runningCount > 0}
                mood={pendingPersonalApprovals.length > 0 ? "approval" : runningCount > 0 ? "working" : "idle"}
                interactive
              />
              <button
                type="button"
                className="personal-drawer-avatar-edit"
                aria-label="修改助理名称"
                title="修改助理名称"
                onClick={() => setEditingName((v) => !v)}
              >
                <EditIcon width={11} height={11} />
              </button>
            </div>

            {editingName ? (
              <form
                className="personal-drawer-rename"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSaveName(nameDraft);
                  setEditingName(false);
                }}
              >
                <input
                  type="text"
                  className="personal-inline-input"
                  aria-label="助理名称"
                  maxLength={24}
                  autoFocus
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setNameDraft(displayName);
                      setEditingName(false);
                    }
                  }}
                />
                <Button type="submit" size="small" variant="primary" disabled={!nameDraft.trim()}>
                  保存
                </Button>
              </form>
            ) : (
              <div className="personal-drawer-name">{displayName}</div>
            )}

            <div className="personal-drawer-status">
              <span className="personal-drawer-status-dot" aria-hidden="true" />
              <span>{runningCount > 0 ? `在线 · ${runningCount} 项活动进行中` : "在线"}</span>
            </div>
          </div>

          <div
            ref={tabListRef}
            className="eidos-segmented eidos-segmented--md eidos-segmented--fill"
            role="tablist"
            aria-label="个人助理面板"
          >
            {tabs.map((tab, index) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className={`eidos-segmented__tab${selected ? " is-active" : ""}`}
                  onClick={() => onTabChange(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {Boolean(tab.count) && (
                    <span className={`eidos-tab-count${tab.warn ? " personal-tab-count--warn" : ""}`}>
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="personal-drawer-scroll" key={activityId ?? activeTab}>
          {activeTab === "activities" && history.error && <p role="alert">{history.error}</p>}
          {activeTab === "activities" && activityId && (
            <div role="tabpanel" aria-label="活动详情" className="personal-activity-detail">
              <Button size="small" variant="ghost" onClick={() => onActivityChange(undefined)}>返回活动</Button>
              {detail && !history.error && (
                <>
                  <h3>{detail.activity.title}</h3>
                  {detail.steps.map((step) => (
                    <section className="personal-activity-step" key={step.id}>
                      <strong>{step.kind === "user_message" ? "你的要求" :
                        step.kind === "assistant_message" ? "助理回复" :
                        step.kind === "follow_up" ? "后续问题" :
                        step.status === "completed" ? "已使用工具" : step.status === "failed" ? "工具执行失败" : "工具调用"}</strong>
                      <p>{step.text}</p>
                    </section>
                  ))}
                  {detail.after && <Button size="small" variant="secondary" disabled={history.loading}
                    onClick={history.more}>查看更多步骤</Button>}
                  {detail.files.map((file) => (
                    <Button size="small" variant="ghost" key={file.itemId + file.path}
                      onClick={() => onOpenSession(detail.activity.sessionId, file)}>
                      {file.title || pathBasename(file.path)}
                    </Button>
                  ))}
                  <Button size="small" variant="secondary" onClick={() => onOpenSession(detail.activity.sessionId)}>
                    查看完整会话
                  </Button>
                </>
              )}
            </div>
          )}
          {activeTab === "activities" && !activityId && (
            <div role="tabpanel" aria-label="活动">
              <div className="personal-drawer-toolbar">
                <div className="personal-drawer-toolbar-left">
                  <span className="personal-drawer-toolbar-title">活动</span>
                  {filterKind !== "all" && (
                    <button
                      type="button"
                      className="personal-filter-chip"
                      onClick={() => setFilterKind("all")}
                      title="清除筛选"
                    >
                      <span>{FILTER_LABELS[filterKind]}</span>
                      <span aria-hidden="true">×</span>
                    </button>
                  )}
                  {showScheduled && (
                    <button
                      type="button"
                      className="personal-filter-chip"
                      onClick={() => setShowScheduled(false)}
                      title="隐藏已安排的活动"
                    >
                      <span>已安排</span>
                      <span aria-hidden="true">×</span>
                    </button>
                  )}
                </div>

                <div className="personal-filter-wrap">
                  <button
                    ref={filterBtnRef}
                    type="button"
                    className={`personal-filter-btn${isFiltered ? " is-filtered" : ""}`}
                    aria-label="筛选活动"
                    aria-haspopup="menu"
                    aria-expanded={filterMenuOpen}
                    title="筛选条件"
                    onClick={() => setFilterMenuOpen((v) => !v)}
                  >
                    <ListFilterIcon width={15} height={15} />
                    <span className="personal-filter-dot" aria-hidden="true" />
                  </button>

                  {filterMenuOpen && (
                    <div
                      ref={filterMenuRef}
                      className="personal-filter-popover"
                      role="menu"
                      aria-label="筛选条件"
                    >
                      <div className="personal-filter-menu-label">筛选条件</div>
                      {(["running", "attention", "completed"] as const).map((kind) => {
                        const selected = filterKind === kind;
                        return (
                          <button
                            key={kind}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={selected}
                            className={`personal-filter-menu-item${selected ? " is-selected" : ""}`}
                            onClick={() => {
                              setFilterKind(selected ? "all" : kind);
                              setFilterMenuOpen(false);
                            }}
                          >
                            <span>{FILTER_LABELS[kind]}</span>
                            {selected && <CheckmarkIcon width={14} height={14} />}
                          </button>
                        );
                      })}
                      <div className="personal-filter-sep" role="separator" />
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={showScheduled}
                        className={`personal-filter-menu-item${showScheduled ? " is-selected" : ""}`}
                        onClick={() => {
                          setShowScheduled((v) => !v);
                          setFilterMenuOpen(false);
                        }}
                      >
                        <span>显示已安排的活动</span>
                        <ClockIcon width={14} height={14} />
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {!showScheduled && upcoming.length > 0 && (
                <section className="personal-drawer-group" aria-label="即将进行">
                  <div className="personal-drawer-group-title">
                    <span>即将进行</span>
                  </div>
                  {upcoming.map((item) => (
                    <div className="personal-activity-row" key={item.id}>
                      <button
                        type="button"
                        className="personal-activity-open"
                        onClick={() => onOpenAutomation?.(item.id)}
                      >
                        <span className="personal-activity-icon personal-activity-icon--sky" aria-hidden="true">
                          <ClockIcon width={16} height={16} />
                        </span>
                        <span className="personal-activity-body">
                          <span className="personal-activity-title">{item.name}</span>
                          <span className="personal-activity-desc">{formatUpcoming(item.nextRunAt!)}</span>
                        </span>
                      </button>
                    </div>
                  ))}
                </section>
              )}

              {showScheduled && (
                <section className="personal-drawer-group" aria-label="已安排的活动">
                  <div className="personal-drawer-group-title">
                    <span>已安排的活动</span>
                    <span>{loadingAutomations ? "加载中…" : automations.length}</span>
                  </div>
                  {!loadingAutomations && automations.length === 0 ? (
                    <p className="personal-drawer-hint">还没有定时安排的活动。</p>
                  ) : (
                    automations.map((item) => (
                      <div className="personal-activity-row" key={item.id}>
                        <button
                          type="button"
                          className="personal-activity-open"
                          onClick={() => onOpenAutomation?.(item.id)}
                        >
                          <span className="personal-activity-icon personal-activity-icon--sky" aria-hidden="true">
                            <ClockIcon width={16} height={16} />
                          </span>
                          <span className="personal-activity-body">
                            <span className="personal-activity-title">{item.name}</span>
                            <span className="personal-activity-desc">{formatAutomationSchedule(item)}</span>
                          </span>
                        </button>
                      </div>
                    ))
                  )}
                </section>
              )}

              {filteredWorks.length === 0 && !showScheduled && upcoming.length === 0 && !history.loading && !history.error ? (
                <EmptyState
                  icon={<ListChecksIcon width={20} height={20} />}
                  title={filterKind === "all" ? "还没有活动" : `没有${FILTER_LABELS[filterKind]}的活动`}
                  description={
                    filterKind === "all"
                      ? "在对话里交代想推进的事，会自动在这里跟踪进展。"
                      : "可以切换或清除筛选条件查看全部活动。"
                  }
                  action={
                    filterKind !== "all" ? (
                      <Button size="small" variant="secondary" onClick={() => setFilterKind("all")}>
                        查看全部活动
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  {(["今天", "昨天", "更早"] as const).map((bucket) => {
                    const items = activeWorksByDate[bucket];
                    if (!items.length) return null;
                    return (
                      <section className="personal-drawer-group" key={bucket}>
                        <div className="personal-drawer-group-title">
                          <span>{bucket}</span>
                        </div>
                        {items.map(renderActivityRow)}
                      </section>
                    );
                  })}

                </>
              )}
            </div>
          )}

          {activeTab === "activities" && !activityId && history.list.before && (
            <Button size="small" variant="secondary" disabled={history.loading} onClick={history.more}>
              加载更早的活动
            </Button>
          )}
          {activeTab === "approvals" && (
            <div role="tabpanel" aria-label="审批">
              {pendingPersonalApprovals.length > 0 && (
                <section className="personal-drawer-group" aria-label="待你批准">
                  <div className="personal-drawer-group-title">
                    <span>待你批准</span>
                    <span>{pendingPersonalApprovals.length}</span>
                  </div>
                  {pendingPersonalApprovals.map(({ request, work }) => renderPendingApprovalCard(request, work))}
                </section>
              )}

              {historyRows.length > 0 && (
                <section className="personal-drawer-group" aria-label="批准记录">
                  <div className="personal-drawer-group-title">
                    <span>批准记录</span>
                  </div>
                  {historyRows.map((item) => {
                    const st = personalApprovalHistoryStatus(item.status);
                    const timeText = formatRelativeTime(item.decidedAt ?? item.createdAt);
                    return (
                      <div className="personal-approval-card" key={item.id}>
                        <div className="personal-approval-top">
                          <ApprovalKindIcon kind={item.kind} />
                          <div className="personal-approval-body">
                            <div className="personal-approval-head">
                              <strong className="personal-approval-title">{item.title}</strong>
                            </div>
                            {item.detail && <div className="personal-approval-desc">{item.detail}</div>}
                            {item.command && (
                              <details className="personal-approval-details">
                                <summary>查看命令</summary>
                                <pre>{item.command}</pre>
                              </details>
                            )}
                            <div className="personal-approval-meta">
                              <span className={`personal-approval-status personal-approval-status--${st.tone}`}>
                                {st.label}
                              </span>
                              {timeText && <span>· {timeText}</span>}
                              <button
                                type="button"
                                className="personal-approval-work-link"
                                onClick={() => onOpenSession(item.sessionId)}
                              >
                                {item.workTitle}
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </section>
              )}

              {pendingPersonalApprovals.length === 0 && historyRows.length === 0 && (
                <EmptyState
                  icon={<ShieldIcon width={20} height={20} />}
                  title="暂无审批记录"
                  description="需要你确认的命令、文件修改或外部权限都会汇总在这里。"
                />
              )}
            </div>
          )}

          {activeTab === "artifacts" && (
            <div role="tabpanel" aria-label="成果">
              {deliveredArtifacts.length === 0 ? (
                <EmptyState
                  icon={<FileTextIcon width={20} height={20} />}
                  title="还没有交付成果"
                  description="活动生成的文档、表格和图片会集中收在这里，方便随时打开或继续修改。"
                />
              ) : (
                <section className="personal-drawer-group" aria-label="交付成果">
                  <div className="personal-drawer-group-title">
                    <span>全部成果</span>
                    <span>{deliveredArtifacts.length}</span>
                  </div>
                  {deliveredArtifacts.map(({ file, work }) => (
                    <DrawerArtifactRow
                      key={`${work.sessionId}:${file.itemId}:${file.path}`}
                      file={file}
                      work={work}
                      onOpenSession={onOpenSession}
                      onReply={onSupplement}
                    />
                  ))}
                </section>
              )}
            </div>
          )}
        </div>

        {(onOpenMemory || onRequestReset) && (
          <div className="personal-drawer-footer">
            {onOpenMemory && (
              <button type="button" className="personal-drawer-memory-btn" onClick={onOpenMemory}>
                <MemorySettingsIcon width={14} height={14} />
                <span>记忆</span>
              </button>
            )}
            {onRequestReset && <button
              type="button"
              className="personal-drawer-reset-btn"
              disabled={!ready || resetting || !canReset}
              onClick={onRequestReset}
            >
              <TrashIcon width={14} height={14} />
              <span>清空记录并重置</span>
            </button>}
          </div>
        )}
      </aside>
    </>
  );
}
