import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PersonalEntry, PersonalFile, PersonalWork } from "../../../shared/personal.js";
import type { Project, Session } from "../contracts.js";
import { removeInlineReferenceTokenById } from "../../../shared/inline-references.js";
import { AlertBanner } from "../components/AlertBanner.js";
import { ArtifactProvider } from "../components/ArtifactContext.js";
import { Button } from "../components/Button.js";
import { Composer } from "../components/Composer.js";
import { DropdownMenu, type DropdownMenuItem } from "../components/DropdownMenu.js";
import { InputContextProvider } from "../components/InputContext.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { CloseIcon, MoreHorizontalIcon } from "../components/MenuIcons.js";
import { ProjectPicker } from "../components/ProjectPicker.js";
import { Tooltip } from "../components/Tooltip.js";
import { PersonalAttachmentBubble, PersonalFileBubble } from "../components/personal/PersonalArtifactCard.js";
import { PersonalBubbleSlips, PersonalPendingDecision } from "../components/personal/PersonalDecisionBubble.js";
import { PersonalDrawer } from "../components/personal/PersonalDrawer.js";
import {
  ActivityIcon,
  ArrowDownIcon,
  ChevronRightTinyIcon,
  CompanionOrb,
  ExcerptIcon,
  ReplyIcon,
  ShieldIcon,
} from "../components/personal/PersonalIcons.js";
import { PersonalOnboarding } from "../components/personal/PersonalOnboarding.js";
import {
  formatChatTimestamp,
  isImageAttachment,
  PERSONAL_ACCESS_LABELS,
  personalWorkStatusLabel,
  personalWorkTitle,
  shouldShowTimeDivider,
} from "../components/personal/personal-helpers.js";
import { usePersonalAssistantName } from "../components/personal/personal-name.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "./useApprovalController.js";
import type { ModelControllerActions, ModelControllerState } from "./useModelController.js";
import { useDraftGit } from "./useDraftGit.js";
import { active, needsDecision, PERSONAL, type usePersonal } from "./usePersonal.js";
import "./PersonalPage.css";

type Controller = ReturnType<typeof usePersonal>;

interface Props {
  controller: Controller;
  ready: boolean;
  projects: Project[];
  sessions: Session[];
  model: ModelControllerState;
  models: ModelControllerActions;
  approval: ApprovalControllerState;
  approvals: ApprovalControllerActions;
  openSession: (id: string, file?: PersonalFile) => void;
  onOpenAutomation?: ((id: string) => void) | undefined;
  settings: (section?: string) => void;
  modelSettings: () => void;
  createProject: () => void;
}

interface TurnGroup {
  key: string;
  speaker: "user" | "agent";
  workId: string | null;
  timeLabel: string;
  entries: PersonalEntry[];
}

function receiptLabel(entry: PersonalEntry): string {
  return (
    entry.prompt ||
    (
      {
        pending: "正在判断…",
        preparing: "准备中…",
        replying: "正在回复…",
        canceled: "已停止",
      } as Record<string, string>
    )[entry.state ?? ""] ||
    ""
  );
}

function groupEntries(entries: readonly PersonalEntry[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const prev = entries[index - 1];
    const speaker: "user" | "agent" = entry.kind === "user" ? "user" : "agent";
    const workId = entry.workId ?? null;
    const showDivider = shouldShowTimeDivider(prev, entry);
    const timeLabel = showDivider ? formatChatTimestamp(entry.createdAt) : "";
    const lastGroup = groups.at(-1);
    const prevHadCompanionBlock = Boolean(
      prev && prev.kind === "user" && ((prev.choices && prev.choices.length > 0) || prev.state === "replying"),
    );
    const canJoin =
      Boolean(lastGroup) &&
      !timeLabel &&
      !prevHadCompanionBlock &&
      lastGroup!.speaker === speaker &&
      (speaker === "user" || lastGroup!.workId === workId);

    if (canJoin && lastGroup) {
      lastGroup.entries.push(entry);
    } else {
      groups.push({
        key: entry.id,
        speaker,
        workId,
        timeLabel,
        entries: [entry],
      });
    }
  }
  return groups;
}

export function PersonalPage(page: Props) {
  const { controller: c, projects, openSession, onOpenAutomation, model, models, ready } = page;
  const {
    snapshot: { works, entries, approvals: approvalHistory = [], before },
    drafts,
    selection,
    select,
    act,
  } = c;

  const { customName, displayName, setName } = usePersonalAssistantName();
  const [picker, setPicker] = useState<PersonalEntry | "draft">();
  const [stopping, setStopping] = useState(new Set<string>());
  const [unread, setUnread] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const activityButtonRef = useRef<HTMLButtonElement>(null);
  const prepend = useRef<number | undefined>(undefined);
  const last = entries.at(-1);
  const draft = drafts.drafts[PERSONAL] ?? { text: "", references: [] };
  const target = selection.target;
  const project = projects.find((p) => p.id === selection.projectId);
  const [owner] = useState(() => "draft-" + crypto.randomUUID());
  const tree = selection.worktree ? "worktree" : "local";

  const git = useDraftGit(
    project
      ? {
          id: owner,
          workspaceRoot: project.workspaceRoot,
          project,
          ...(project.roots ? { roots: project.roots } : {}),
          executionMode: tree,
          taskStatus: "new",
          createdAt: 0,
          updatedAt: 0,
        }
      : undefined,
    ready,
  );

  const shared = Boolean(
    project && page.sessions.some((s) => s.project?.id === project.id && !s.worktree && s.activeRunStatus),
  );
  const byId = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const decisions = useMemo(() => works.filter(needsDecision), [works]);
  const runningBackgroundWorks = useMemo(
    () => works.filter((w) => active(w) && !needsDecision(w)),
    [works],
  );
  const hasRunningWork = runningBackgroundWorks.length > 0;
  const personalSessionIds = useMemo(() => new Set(works.map((w) => w.sessionId)), [works]);
  const personalRunIds = useMemo(() => new Set(works.map((w) => w.runId).filter(Boolean)), [works]);
  const pendingApprovalCount = useMemo(
    () =>
      page.approval.approvals.filter(
        (req) => personalSessionIds.has(req.sessionId) || personalRunIds.has(req.runId),
      ).length,
    [page.approval.approvals, personalSessionIds, personalRunIds],
  );
  const lastForRun = useMemo(
    () => new Map(entries.filter((e) => e.workId && e.state === "sent").map((e) => [e.workId!, e.id])),
    [entries],
  );
  const turnGroups = useMemo(() => groupEntries(entries), [entries]);

  useLayoutEffect(() => {
    const el = feed.current;
    if (!el) return;
    const column = el.firstElementChild;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (c.scroll.current === null) el.scrollTop = el.scrollHeight;
          })
        : undefined;
    if (column) observer?.observe(column);
    el.scrollTop = c.scroll.current ?? el.scrollHeight;
    editor.current?.focus();
    return () => {
      observer?.disconnect();
      if (c.scroll.current !== null) c.scroll.current = el.scrollTop;
    };
  }, []);

  useLayoutEffect(() => {
    const el = feed.current;
    if (!el) return;
    if (prepend.current !== undefined && !c.loadingMore) {
      el.scrollTop += el.scrollHeight - prepend.current;
      prepend.current = undefined;
    } else if (c.scroll.current === null) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries, works, c.loadingMore]);

  useEffect(() => {
    if (c.scroll.current !== null && last) setUnread(true);
  }, [last?.id]);

  useEffect(() => {
    if (!c.listOpen || picker) return;
    const close = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("[role=dialog], [role=menu], [role=listbox]")
      ) {
        c.setListOpen(false);
        activityButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [c.listOpen, picker]);

  const focusEditor = () => {
    if (window.innerWidth <= 1180) c.setListOpen(false);
    requestAnimationFrame(() => editor.current?.focus());
  };

  const stopRun = async (work: PersonalWork) => {
    const runId = work.runId;
    if (!runId || stopping.has(runId)) return false;
    setStopping((prev) => new Set(prev).add(runId));
    const done = await act(() => window.eidosRuntime.cancelRun(runId));
    setStopping((prev) => {
      const next = new Set(prev);
      next.delete(runId);
      return next;
    });
    return done;
  };

  const cancelEntry = (entry: PersonalEntry) =>
    act(() =>
      window.eidosRuntime.personal("personal/cancel", {
        operationId: crypto.randomUUID(),
        messageId: entry.id,
        attemptId: entry.attemptId!,
      }),
    );

  const resolveEntry = (
    entry: PersonalEntry,
    choiceId: string,
    extra: { workId?: string; projectId?: string } = {},
  ) =>
    act(() =>
      window.eidosRuntime.personal("personal/resolve", {
        operationId: crypto.randomUUID(),
        messageId: entry.id,
        expectedRevision: entry.revision!,
        choiceId,
        ...extra,
      }),
    );

  const supplementWork = (work: PersonalWork) => {
    select((s) => ({ target: work, ...(s.excerpt ? { excerpt: s.excerpt } : {}) }));
    focusEditor();
  };

  const toggleCompleted = (work: PersonalWork) => {
    void act(() =>
      window.eidosRuntime.personal("personal/setCompleted", {
        operationId: crypto.randomUUID(),
        workId: work.id,
        expectedRevision: work.revision,
        completed: !work.completed,
      }),
    );
  };

  const handleExcerptFromEntry = (entry: PersonalEntry) => {
    if (!entry.text) return;
    select({ excerpt: { entry, text: entry.text.slice(0, 8000) } });
    c.openDrawerTab("activities");
  };

  const buildRedirectItems = (entry: PersonalEntry): DropdownMenuItem[] => {
    if (!works.length) {
      return [{ key: "none", label: "暂无其他活动", disabled: true }];
    }
    return works.map((x) => ({
      key: `redirect-${x.id}`,
      label: `${personalWorkTitle(x)} · ${PERSONAL_ACCESS_LABELS[x.approvalMode]}`,
      onClick: () => {
        if (entry.state === "sent") {
          if (draft.text || draft.references.length) {
            c.setError("输入框里还有草稿，请先处理后再重新交办。");
            return;
          }
          supplementWork(x);
          drafts.update(PERSONAL, (d) => ({ ...d, text: entry.text }));
        } else {
          void resolveEntry(entry, "redirect", { workId: x.id });
        }
      },
    }));
  };

  const handleQuickPrompt = (text: string) => {
    drafts.update(PERSONAL, (d) => ({ ...d, text }));
    focusEditor();
  };

  const renderUserEntry = (entry: PersonalEntry) => {
    const work = entry.workId ? byId.get(entry.workId) : undefined;
    const isPending = ["choice", "pending", "held", "failed", "replying", "preparing"].includes(entry.state ?? "");
    const stateText = receiptLabel(entry);
    const imageAttachments = (entry.attachmentItems ?? []).filter(isImageAttachment);
    const fileAttachments = (entry.attachmentItems ?? []).filter((item) => !isImageAttachment(item));
    const fallbackAttachmentLabels = !entry.attachmentItems?.length ? (entry.attachments ?? []) : [];
    const isLastSentForActiveWork = Boolean(
      work && entry.state === "sent" && work.runId === entry.runId && lastForRun.get(work.id) === entry.id,
    );

    const moreMenuItems: DropdownMenuItem[] = [];
    if (entry.state === "sent" && work) {
      moreMenuItems.push(
        { key: "detail", label: "查看过程", onClick: () => openSession(work.sessionId) },
        { key: "forward", label: "重新交办（不撤销原执行）", children: buildRedirectItems(entry) },
      );
    } else if (["choice", "pending", "held", "failed"].includes(entry.state ?? "")) {
      moreMenuItems.push({ key: "redirect", label: "改投到其他活动", children: buildRedirectItems(entry) });
    }

    return (
      <Fragment key={entry.id}>
        {entry.excerpt && <blockquote className="personal-bubble-quote">{entry.excerpt}</blockquote>}

        {imageAttachments.map((att) => (
          <div className="personal-bubble-row" key={att.id}>
            <PersonalAttachmentBubble attachment={att} />
          </div>
        ))}

        {(entry.text || fileAttachments.length > 0 || fallbackAttachmentLabels.length > 0) && (
          <div className="personal-bubble-row" data-entry={entry.id}>
            <div className="personal-bubble personal-bubble--user">
              {entry.text && <div className="personal-bubble-text">{entry.text}</div>}
              {(fileAttachments.length > 0 || fallbackAttachmentLabels.length > 0) && (
                <div className="personal-user-attachments">
                  {fileAttachments.map((att) => (
                    <PersonalAttachmentBubble key={att.id} attachment={att} />
                  ))}
                  {fallbackAttachmentLabels.map((label) => (
                    <span className="personal-attachment-pill" key={label}>
                      {label}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="personal-whisper-actions">
              {isLastSentForActiveWork && work && active(work) && (
                <button
                  type="button"
                  className="personal-whisper-chip"
                  onClick={() => supplementWork(work)}
                >
                  补充
                </button>
              )}
              {isLastSentForActiveWork && work && active(work) && work.runId && (
                <button
                  type="button"
                  className="personal-whisper-chip"
                  disabled={!ready || stopping.has(work.runId)}
                  onClick={() => void stopRun(work)}
                >
                  {stopping.has(work.runId) ? "正在停止" : "停止本轮"}
                </button>
              )}
              {moreMenuItems.length > 0 && (
                <DropdownMenu
                  trigger={<MoreHorizontalIcon />}
                  triggerClassName="personal-whisper-btn"
                  triggerAriaLabel={work ? `消息操作 · ${work.title}` : "消息操作"}
                  align="right"
                  items={moreMenuItems}
                />
              )}
            </div>
          </div>
        )}

        {/* Quiet routing receipt / held pill / failure recovery */}
        {entry.state === "held" && (
          <div className="personal-receipt-held" role="status">
            <span>
              {work ? `${work.title} · ` : ""}
              {stateText || "已暂存，当前步骤结束后自动送入"}
            </span>
            <button type="button" onClick={() => void cancelEntry(entry)}>
              撤回补充
            </button>
          </div>
        )}

        {entry.state === "sent" && entry.delivery === "canceled" && (
          <div className="personal-receipt">
            <span>本轮结束前未生效</span>
            <button
              type="button"
              className="personal-receipt-action"
              onClick={() => {
                if (draft.text || draft.references.length) {
                  c.setError("输入框里还有草稿，请先处理后再继续。");
                  return;
                }
                if (work) supplementWork(work);
                drafts.update(PERSONAL, (d) => ({ ...d, text: entry.text }));
              }}
            >
              继续一轮
            </button>
          </div>
        )}

        {(entry.state === "pending" || entry.state === "preparing") && (
          <div className="personal-receipt personal-receipt--live">
            <span className="live-activity-triad personal-mini-triad" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>{stateText}</span>
            {entry.state === "pending" && (
              <button type="button" className="personal-receipt-action" onClick={() => void cancelEntry(entry)}>
                取消
              </button>
            )}
          </div>
        )}

        {entry.state === "canceled" && (
          <div className="personal-receipt">
            <span>{stateText || "已停止"}</span>
          </div>
        )}

        {entry.state === "failed" && (
          <div className="personal-receipt personal-receipt--error">
            <span>{stateText || "处理失败"}</span>
            {!work && (
              <button type="button" className="personal-receipt-action" onClick={() => void resolveEntry(entry, "new")}>
                新活动
              </button>
            )}
            <button type="button" className="personal-receipt-action" onClick={() => void resolveEntry(entry, "retry")}>
              重试
            </button>
            {isPending && (
              <button type="button" className="personal-receipt-action" onClick={() => void cancelEntry(entry)}>
                取消
              </button>
            )}
          </div>
        )}

        {/* In-bubble disambiguation / route confirmation choices rendered naturally on the agent side */}
        {entry.choices && entry.choices.length > 0 && (
          <div className="personal-turn-group personal-turn-group--agent personal-turn-group--inline-reply">
            <div className="personal-bubble-row">
              <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
                <p>{entry.prompt || "你想把这条消息交给哪项活动处理？"}</p>
                <PersonalBubbleSlips
                  options={entry.choices.map((opt) => ({
                    id: opt.id,
                    title: opt.label,
                    onClick: () => {
                      if (opt.id === "project") {
                        setPicker(entry);
                        return;
                      }
                      if (opt.id.startsWith("stop:")) {
                        const targetWork = byId.get(opt.workId ?? "");
                        if (targetWork && targetWork.runId === opt.runId && active(targetWork)) {
                          void stopRun(targetWork).then((done) => {
                            if (done) void cancelEntry(entry);
                          });
                        } else {
                          c.setError("该轮执行已结束");
                        }
                        return;
                      }
                      void resolveEntry(entry, opt.id);
                    },
                  }))}
                />
                <div className="personal-slip-hint">
                  <span>点选上方任意一项继续</span>
                  <span className="personal-slip-links">
                    {works.length > 0 && (
                      <DropdownMenu
                        trigger={<span className="personal-slip-link">改投</span>}
                        triggerClassName="personal-slip-dropdown-trigger"
                        triggerAriaLabel="改投到其他活动"
                        align="right"
                        items={buildRedirectItems(entry)}
                      />
                    )}
                    <button type="button" className="personal-slip-link" onClick={() => void cancelEntry(entry)}>
                      取消
                    </button>
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Live streaming assistant reply directly under the user bubble */}
        {entry.state === "replying" && (
          <div className="personal-turn-group personal-turn-group--agent personal-turn-group--inline-reply">
            <div className="personal-bubble-row">
              <div className="personal-bubble personal-bubble--agent">
                <MarkdownContent content={entry.prompt || "正在回复…"} isStreaming />
              </div>
              <div className="personal-whisper-actions personal-whisper-actions--visible">
                <button type="button" className="personal-whisper-chip" onClick={() => void cancelEntry(entry)}>
                  停止回复
                </button>
              </div>
            </div>
          </div>
        )}
      </Fragment>
    );
  };

  const renderAgentEntry = (entry: PersonalEntry) => {
    const work = entry.workId ? byId.get(entry.workId) : undefined;
    const moreItems: DropdownMenuItem[] = [];
    if (work) {
      moreItems.push(
        { key: "detail", label: "查看过程", onClick: () => openSession(work.sessionId) },
        { key: "supplement", label: "补充到这项活动", onClick: () => supplementWork(work) },
      );
      if (entry.text) {
        moreItems.push({
          key: "excerpt",
          label: "摘录到其他活动",
          onClick: () => handleExcerptFromEntry(entry),
        });
      }
    }

    return (
      <Fragment key={entry.id}>
        {entry.text && (
          <div className="personal-bubble-row" data-entry={entry.id}>
            <div className="personal-bubble personal-bubble--agent">
              <MarkdownContent content={entry.text} />
            </div>
            {work && (
              <div className="personal-whisper-actions">
                <Tooltip content="继续这项活动">
                  <button
                    type="button"
                    className="personal-whisper-btn"
                    aria-label="继续"
                    onClick={() => {
                      select({ reply: { id: entry.id, title: work.title } });
                      focusEditor();
                    }}
                  >
                    <ReplyIcon width={14} height={14} />
                  </button>
                </Tooltip>
                {entry.text && (
                  <Tooltip content="摘录到其他活动">
                    <button
                      type="button"
                      className="personal-whisper-btn"
                      aria-label="摘录到其他活动"
                      onClick={() => handleExcerptFromEntry(entry)}
                    >
                      <ExcerptIcon width={14} height={14} />
                    </button>
                  </Tooltip>
                )}
                <DropdownMenu
                  trigger={<MoreHorizontalIcon />}
                  triggerClassName="personal-whisper-btn"
                  triggerAriaLabel={`回复操作 · ${work.title}`}
                  align="left"
                  items={moreItems}
                />
              </div>
            )}
          </div>
        )}

        {work &&
          entry.files?.map((file) => (
            <div className="personal-bubble-row" key={file.itemId + file.path}>
              <PersonalFileBubble file={file} work={work} onOpenFile={openSession} />
            </div>
          ))}
      </Fragment>
    );
  };

  const hasComposerContext = Boolean(selection.excerpt || selection.reply || target || selection.newWork || (shared && !selection.worktree));
  const showEmptyOnboarding = !entries.length && !decisions.length && !runningBackgroundWorks.length;

  return (
    <ArtifactProvider value={undefined}>
      <div className="personal-page">
        <header className="workspace-header personal-header">
          <div className="personal-header-left" />

          <button
            type="button"
            className="personal-header-companion"
            aria-label={`${displayName} · 打开资料与活动`}
            onClick={() => c.toggleDrawerTab("activities")}
          >
            <CompanionOrb size="md" busy={hasRunningWork} />
            <span className="personal-header-pill">
              <span>{displayName}</span>
              <ChevronRightTinyIcon width={11} height={11} />
            </span>
          </button>

          <div className="personal-header-right">
            <div className="personal-header-capsule" role="group" aria-label="活动与审批">
              <Tooltip content={pendingApprovalCount > 0 ? `待你批准 (${pendingApprovalCount})` : "审批记录"}>
                <button
                  type="button"
                  className="personal-capsule-btn"
                  aria-label={pendingApprovalCount > 0 ? `审批 · ${pendingApprovalCount}` : "审批"}
                  aria-pressed={c.listOpen && c.drawerTab === "approvals"}
                  onClick={() => c.toggleDrawerTab("approvals")}
                >
                  <ShieldIcon width={16} height={16} />
                  {pendingApprovalCount > 0 && (
                    <span className="personal-capsule-badge" aria-hidden="true">
                      {pendingApprovalCount}
                    </span>
                  )}
                </button>
              </Tooltip>

              <Tooltip content="活动">
                <button
                  ref={activityButtonRef}
                  type="button"
                  className="personal-capsule-btn"
                  aria-label={c.attention ? `活动 · ${c.attention}` : "活动"}
                  aria-expanded={c.listOpen}
                  aria-pressed={c.listOpen && c.drawerTab === "activities"}
                  onClick={() => c.toggleDrawerTab("activities")}
                >
                  <ActivityIcon width={16} height={16} />
                  {hasRunningWork && <span className="personal-capsule-live-dot" aria-hidden="true" />}
                </button>
              </Tooltip>
            </div>
          </div>
        </header>

        <div className="personal-body">
          <div className="workspace-main personal-chat">
            <div
              className="personal-feed"
              ref={feed}
              onScroll={(event) => {
                const el = event.currentTarget;
                const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                const atBottom = distanceFromBottom < 48;
                c.scroll.current = atBottom ? null : el.scrollTop;
                setScrolledUp(distanceFromBottom > 180);
                if (atBottom) setUnread(false);
              }}
            >
              <div className="personal-column">
                {before && (
                  <div className="personal-load-more">
                    <Button
                      size="small"
                      variant="ghost"
                      loading={c.loadingMore}
                      onClick={() => {
                        prepend.current = feed.current?.scrollHeight;
                        void c.loadMore();
                      }}
                    >
                      查看更早消息
                    </Button>
                  </div>
                )}

                {showEmptyOnboarding && (
                  <PersonalOnboarding
                    customName={customName}
                    displayName={displayName}
                    onSaveName={setName}
                    onQuickPrompt={handleQuickPrompt}
                  />
                )}

                {turnGroups.map((group) => (
                  <Fragment key={group.key}>
                    {group.timeLabel && <div className="personal-time-divider">{group.timeLabel}</div>}
                    <article className={`personal-turn-group personal-turn-group--${group.speaker}`}>
                      {group.entries.map((entry) =>
                        group.speaker === "user" ? renderUserEntry(entry) : renderAgentEntry(entry),
                      )}
                    </article>
                  </Fragment>
                ))}

                {/* Compact live running activity pills (reusing Eidos Orbital Triad animation) */}
                {runningBackgroundWorks.length > 0 && (
                  <div className="personal-live-stack" aria-label="进行中的活动">
                    {runningBackgroundWorks.map((w) => (
                      <div className="personal-live-pill" key={w.id}>
                        <button
                          type="button"
                          className="personal-live-main"
                          title={w.location}
                          onClick={() => openSession(w.sessionId)}
                        >
                          <span className="live-activity-triad personal-mini-triad" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                          <span className="personal-live-name">{w.title}</span>
                          <span className="personal-live-status">{personalWorkStatusLabel(w)}…</span>
                        </button>
                        <div className="personal-live-controls">
                          <Button size="small" variant="ghost" onClick={() => supplementWork(w)}>
                            补充
                          </Button>
                          {w.runId && (
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={!ready || stopping.has(w.runId)}
                              onClick={() => void stopRun(w)}
                            >
                              {stopping.has(w.runId) ? "正在停止" : "停止本轮"}
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {decisions.map((w) => (
                  <PersonalPendingDecision
                    key={w.id}
                    work={w}
                    ready={ready}
                    approval={page.approval}
                    approvals={page.approvals}
                    onOpenSession={openSession}
                    onOpenApprovalsTab={() => c.openDrawerTab("approvals")}
                    onRefresh={c.refresh}
                  />
                ))}
              </div>
            </div>

            <div className="personal-composer-stage">
              {(unread || scrolledUp) && (
                <button
                  type="button"
                  className="personal-jump-pill"
                  onClick={() => {
                    if (feed.current) {
                      feed.current.scrollTo({ top: feed.current.scrollHeight, behavior: "smooth" });
                    }
                    c.scroll.current = null;
                    setUnread(false);
                    setScrolledUp(false);
                  }}
                >
                  <ArrowDownIcon width={13} height={13} />
                  <span>{unread ? "新消息" : "回到最新"}</span>
                </button>
              )}

              <div className="personal-column personal-controls">
                {(c.error || drafts.error) && (
                  <AlertBanner
                    tone="error"
                    onClose={() => c.setError("")}
                    action={
                      <Button
                        size="small"
                        variant="ghost"
                        onClick={() => {
                          c.setError("");
                          c.refresh();
                        }}
                      >
                        刷新
                      </Button>
                    }
                  >
                    {c.error || drafts.error}
                  </AlertBanner>
                )}

                {hasComposerContext && (
                  <div className="personal-composer-context">
                    {selection.excerpt && (
                      <div className="personal-excerpt">
                        <div className="personal-excerpt-body">
                          <div className="personal-excerpt-label">
                            摘录 · {byId.get(selection.excerpt.entry.workId ?? "")?.title || "对话内容"}
                          </div>
                          <textarea
                            aria-label="将要发送的摘录"
                            value={selection.excerpt.text}
                            onChange={(evt) => {
                              const text = evt.target.value;
                              select({ ...selection, excerpt: { entry: selection.excerpt!.entry, text } });
                            }}
                          />
                        </div>
                        <button
                          type="button"
                          className="icon-button personal-excerpt-close"
                          aria-label="移除摘录"
                          onClick={() => select({})}
                        >
                          <CloseIcon />
                        </button>
                      </div>
                    )}

                    {(selection.reply || target || selection.newWork) && (
                      <div className="personal-context-chips">
                        <span className="personal-ctx-chip" title={target?.location}>
                          <span>
                            {target
                              ? `补充到 ${personalWorkTitle(target)} · ${PERSONAL_ACCESS_LABELS[target.approvalMode]}`
                              : selection.reply
                                ? `引用 ${selection.reply.title}`
                                : "新活动"}
                          </span>
                          <button
                            type="button"
                            aria-label="取消当前上下文"
                            onClick={() => select({})}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    )}

                    {shared && !selection.worktree && (
                      <div className="personal-shared-hint">
                        <span>这个项目还有活动正在本地运行。</span>
                        {project?.gitAvailable && (
                          <button
                            type="button"
                            className="personal-slip-link"
                            onClick={() => select({ ...selection, worktree: true, newWork: true })}
                          >
                            切到独立工作树
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <InputContextProvider
                sessionId={owner}
                workspaceRoot={project?.workspaceRoot}
                projectId={project?.id}
                ready={drafts.ready && ready}
                currentText={draft.text}
                currentReferences={draft.references}
                onAdd={(_, r) => drafts.add(PERSONAL, r)}
                onInsert={(_, r, range) => drafts.insert(PERSONAL, r, range)}
                onReplace={(_, id, r) => drafts.replace(PERSONAL, id, r)}
                onPasteQuery={(_, p, range) => drafts.paste(PERSONAL, p, range)}
                onSettings={page.settings}
                onNavigateToSession={openSession}
              >
                <Composer
                  ref={editor}
                  composerMode={ready ? "idle" : "read_only"}
                  activeRun={undefined}
                  input={draft.text}
                  draftReady={drafts.ready}
                  references={draft.references}
                  teamAvailable={false}
                  placeholder={customName ? `给 ${displayName} 发消息…` : "发消息，或直接交代想推进的事…"}
                  onRemoveReference={(id) =>
                    drafts.update(PERSONAL, (d) => ({
                      text: removeInlineReferenceTokenById(d.text, id),
                      references: d.references.filter((r) => r.id !== id),
                    }))
                  }
                  onReplaceReference={(id, r) => drafts.replace(PERSONAL, id, r)}
                  modelList={model.list}
                  modelConfigured={Boolean(model.list?.models.length)}
                  modelLoading={model.loading}
                  selectedModelId={model.selectedModelId}
                  onModelChange={models.selectModel}
                  reasoningSelection={model.reasoningSelection}
                  onReasoningSelectionChange={(level) => {
                    if (model.selectedModelId) models.setReasoningSelection(model.selectedModelId, level);
                  }}
                  onOpenModelSettings={page.modelSettings}
                  contextUsage={undefined}
                  showContextIndicator={false}
                  submitKind={undefined}
                  cancelingRunId={undefined}
                  isSubmitting={c.sending}
                  onInputChange={(text) => drafts.update(PERSONAL, (d) => ({ ...d, text }))}
                  onSubmit={() => {
                    if (
                      selection.excerpt &&
                      (!target ||
                        !selection.excerpt.text.trim() ||
                        !selection.excerpt.entry.text.includes(selection.excerpt.text))
                    ) {
                      c.setError("请选择目标活动，摘录请保留连续的原文。");
                      c.openDrawerTab("activities");
                      return;
                    }
                    if (model.selectedModelId) {
                      c.scroll.current = null;
                      void c.send(model.selectedModelId, model.reasoningSelection, git.prepareSubmission).then(focusEditor);
                    }
                  }}
                  onCancel={() => {}}
                  onNewPersonalWork={() => select({ newWork: true })}
                  approvalMode={selection.mode ?? "manual"}
                  onApprovalModeChange={target ? undefined : (mode) => select({ ...selection, mode })}
                  showSessionContext={Boolean(project) && !target && !selection.reply}
                  project={project ?? null}
                  projectless={!project}
                  onSelectProject={() => setPicker("draft")}
                  onLeaveProject={() => select({})}
                  executionMode={tree}
                  draftGit={selection.worktree ? git.view : undefined}
                  onExecutionModeChange={(mode) => select({ ...selection, worktree: mode === "worktree", newWork: true })}
                />
              </InputContextProvider>
            </div>
          </div>

          <PersonalDrawer
            open={c.listOpen}
            activeTab={c.drawerTab}
            onTabChange={c.setDrawerTab}
            onClose={() => c.setListOpen(false)}
            displayName={displayName}
            onSaveName={setName}
            works={works}
            entries={entries}
            approvalHistory={approvalHistory}
            approval={page.approval}
            approvals={page.approvals}
            ready={ready}
            hasExcerpt={Boolean(selection.excerpt)}
            stoppingRunIds={stopping}
            onOpenSession={openSession}
            onSupplement={supplementWork}
            onStopRun={(w) => void stopRun(w)}
            onToggleCompleted={toggleCompleted}
            onOpenAutomation={onOpenAutomation}
          />
        </div>

        <ProjectPicker
          open={Boolean(picker)}
          projects={projects}
          selectedProjectId={project?.id}
          onSelect={(p) => {
            if (picker && picker !== "draft") void resolveEntry(picker, "project", { projectId: p.id });
            else select({ projectId: p.id, ...(selection.newWork ? { newWork: true } : {}) });
            setPicker(undefined);
          }}
          onCreate={() => {
            setPicker(undefined);
            page.createProject();
          }}
          onClose={() => setPicker(undefined)}
        />
      </div>
    </ArtifactProvider>
  );
}
