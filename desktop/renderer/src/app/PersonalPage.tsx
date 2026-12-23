import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PersonalEntry, PersonalWork } from "../../../shared/personal.js";
import type { Project, Session } from "../contracts.js";
import { removeInlineReferenceTokenById } from "../../../shared/inline-references.js";
import { AlertBanner } from "../components/AlertBanner.js";
import { ArtifactProvider, WebLinkProvider } from "../components/ArtifactContext.js";
import { Button } from "../components/Button.js";
import { Composer } from "../components/Composer.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { DropdownMenu, type DropdownMenuItem } from "../components/DropdownMenu.js";
import { InputContextProvider } from "../components/InputContext.js";
import { ThinkingTriadIcon } from "../components/LiveActivityLine.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { CloseIcon, MoreHorizontalIcon } from "../components/MenuIcons.js";
import { ProjectPicker } from "../components/ProjectPicker.js";
import { Tooltip } from "../components/Tooltip.js";
import { PersonalAttachmentBubble, PersonalFileBubble } from "../components/personal/PersonalArtifactCard.js";
import { PersonalBubbleSlips, PersonalPendingDecision } from "../components/personal/PersonalDecisionBubble.js";
import { PersonalDrawer } from "../components/personal/PersonalDrawer.js";
import { PersonalFilePreview, usePersonalFilePreview } from "../components/personal/PersonalFilePreview.js";
import {
  ArrowDownIcon,
  ChevronRightTinyIcon,
  CompanionOrb,
  ExcerptIcon,
  ListChecksIcon,
  ReplyIcon,
} from "../components/personal/PersonalIcons.js";
import { PersonalOnboarding } from "../components/personal/PersonalOnboarding.js";
import {
  formatChatTimestamp,
  isImageAttachment,
  personalWorkTitle,
  shouldShowTimeDivider,
  workForApproval,
} from "../components/personal/personal-helpers.js";
import { usePersonalAssistantName } from "../components/personal/personal-name.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "./useApprovalController.js";
import type { ModelControllerActions, ModelControllerState } from "./useModelController.js";
import { useDraftGit } from "./useDraftGit.js";
import { active, PERSONAL, type usePersonal } from "./usePersonal.js";
import { usePersonalModel } from "./usePersonalModel.js";
import { userFacingError } from "../session-state.js";
import { t, getLanguage } from "../../../shared/i18n/index.js";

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
  openSession: (id: string) => void;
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

function liveReplies(entries: readonly PersonalEntry[], hasRunningWork: boolean): (PersonalEntry | undefined)[] {
  const replies = entries.filter((entry) => entry.state === "replying");
  const streaming = replies.filter((entry) => entry.prompt?.trim());
  if (streaming.length) return streaming;

  // Keep one placeholder at the end, even when a previous turn finishes out of order.
  const waiting = replies[0] ?? entries.find((entry) => entry.state === "pending" || entry.state === "preparing");
  return waiting || hasRunningWork ? [waiting] : [];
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
    const prevHadCompanionBlock = prev?.kind === "user" && prev.choices?.length;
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
  const { controller: c, projects, openSession, onOpenAutomation, models, ready } = page;
  const model = usePersonalModel(page.model);
  const {
    snapshot: { works, entries, approvals: approvalHistory = [], before },
    drafts,
    selection,
    select,
    act,
  } = c;

  const { customName, displayName, loaded: nameLoaded, setName, reload: reloadName } = usePersonalAssistantName();
  const filePreview = usePersonalFilePreview(c.setError);
  const [picker, setPicker] = useState<PersonalEntry | "draft">();
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string>();
  const resetOperationIdRef = useRef<string | undefined>(undefined);
  const [stopping, setStopping] = useState(new Set<string>());
  const [unread, setUnread] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const activityButtonRef = useRef<HTMLButtonElement>(null);
  const prepend = useRef<number | undefined>(undefined);
  const last = entries.at(-1);
  const [activityId, setActivityId] = useState<string>();
  useEffect(() => {
    if (!c.listOpen || c.drawerTab !== "activities") setActivityId(undefined);
  }, [c.listOpen, c.drawerTab]);
  const latestChat = entries.findLast((entry) => entry.kind !== "result");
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
  const { decisions } = c;
  const hasRunningWork = works.some((work) => active(work) && !decisions.some((item) => item.work === work));
  const replies = liveReplies(entries, hasRunningWork);
  const hasAnyActiveWork = useMemo(() => works.some(active), [works]);
  const canResetPersonal = Boolean(
    entries.length > 0 ||
      works.length > 0 ||
      customName ||
      draft.text.trim() ||
      draft.references.length > 0,
  );
  const pendingApprovalCount = useMemo(
    () => page.approval.approvals.filter((request) => workForApproval(request, works, approvalHistory)).length,
    [page.approval.approvals, works, approvalHistory],
  );
  const lastForRun = useMemo(
    () => new Map(entries.filter((e) => e.workId && e.state === "sent").map((e) => [e.workId!, e.id])),
    [entries],
  );
  const turnGroups = useMemo(() => groupEntries(entries), [entries, getLanguage()]);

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

  const seenLast = useRef(last?.id);
  useEffect(() => {
    // Coming back to the page is not a new message.
    if (seenLast.current === last?.id) return;
    seenLast.current = last?.id;
    if (c.scroll.current !== null && last) setUnread(true);
  }, [last?.id]);

  useEffect(() => {
    if (!c.listOpen || picker || confirmResetOpen) return;
    const close = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")
      ) {
        c.setListOpen(false);
        requestAnimationFrame(() => activityButtonRef.current?.focus());
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [c.listOpen, picker, confirmResetOpen]);

  const focusEditor = () => {
    if (window.innerWidth <= 900) c.setListOpen(false);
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
    extra: { projectId?: string } = {},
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

  const handleConfirmReset = async () => {
    if (resetting) return;
    if (hasAnyActiveWork) {
      setResetError(t("还有活动正在进行中，请先停止后再清理。"));
      return;
    }
    setResetting(true);
    setResetError(undefined);
    const operationId = resetOperationIdRef.current ?? crypto.randomUUID();
    resetOperationIdRef.current = operationId;
    try {
      await c.reset(operationId);
      resetOperationIdRef.current = undefined;
      // Runtime clears the assistant name in the same reset.
      void reloadName();
      setUnread(false);
      setScrolledUp(false);
      setConfirmResetOpen(false);
    } catch (cause) {
      setResetError(userFacingError(cause));
    } finally {
      setResetting(false);
    }
  };

  const handleExcerptFromEntry = (entry: PersonalEntry) => {
    if (!entry.text) return;
    select({ excerpt: { entry, text: entry.text.slice(0, 8000) } });
    c.openDrawerTab("activities");
  };

  const handleQuickPrompt = (text: string) => {
    drafts.update(PERSONAL, (d) => ({ ...d, text }));
    focusEditor();
  };

  const renderUserEntry = (entry: PersonalEntry) => {
    const work = entry.workId ? byId.get(entry.workId) : undefined;
    const imageAttachments = (entry.attachmentItems ?? []).filter(isImageAttachment);
    const fileAttachments = (entry.attachmentItems ?? []).filter((item) => !isImageAttachment(item));
    const fallbackAttachmentLabels = !entry.attachmentItems?.length ? (entry.attachments ?? []) : [];
    const isLastSentForActiveWork = Boolean(
      work && entry.state === "sent" && work.runId === entry.runId && lastForRun.get(work.id) === entry.id,
    );

    const hasBubble = Boolean(entry.text || fileAttachments.length || fallbackAttachmentLabels.length);

    return (
      <Fragment key={entry.id}>
        {entry.excerpt && <blockquote className="personal-bubble-quote">{entry.excerpt}</blockquote>}

        {imageAttachments.map((att) => (
          <div className="personal-bubble-row" key={att.id}>
            <PersonalAttachmentBubble attachment={att} />
          </div>
        ))}

        {hasBubble && (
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

            {entry.state === "sent" && work && (
              <div className="personal-whisper-actions">
                {isLastSentForActiveWork && active(work) && (
                  <button type="button" className="personal-whisper-chip" onClick={() => supplementWork(work)}>
                    {t("补充")}
                  </button>
                )}
                {isLastSentForActiveWork && active(work) && work.runId && (
                  <button
                    type="button"
                    className="personal-whisper-chip"
                    disabled={!ready || stopping.has(work.runId)}
                    onClick={() => void stopRun(work)}
                  >
                    {stopping.has(work.runId) ? t("正在停止") : t("停止本轮")}
                  </button>
                )}
                <button type="button" className="personal-whisper-chip" onClick={() => openSession(work.sessionId)}>
                  {t("查看过程")}
                </button>
              </div>
            )}
          </div>
        )}

        {entry.state === "held" && (
          <div className="personal-receipt-held" role="status">
            <span>
              {work ? `${work.title} · ` : ""}
              {entry.prompt || t("已暂存，当前步骤结束后自动送入")}
            </span>
            <button type="button" onClick={() => void cancelEntry(entry)}>
              {t("撤回补充")}
            </button>
          </div>
        )}

        {entry.state === "sent" && entry.delivery === "canceled" && (
          <div className="personal-receipt">
            <span>{t("本轮结束前未生效")}</span>
            <button
              type="button"
              className="personal-receipt-action"
              onClick={() => {
                if (draft.text || draft.references.length) {
                  c.setError(t("输入框里还有草稿，请先处理后再继续。"));
                  return;
                }
                if (work) supplementWork(work);
                drafts.update(PERSONAL, (d) => ({ ...d, text: entry.text }));
              }}
            >
              {t("继续一轮")}
            </button>
          </div>
        )}

        {entry.state === "canceled" && (
          <div className="personal-receipt">
            <span>{entry.prompt || t("已停止")}</span>
          </div>
        )}

        {entry.state === "failed" && (
          <div className="personal-receipt personal-receipt--error">
            <span>{entry.prompt || t("处理失败")}</span>
            <button type="button" className="personal-receipt-action" onClick={() => void resolveEntry(entry, "retry")}>
              {t("重试")}
            </button>
          </div>
        )}

        {entry.choices && entry.choices.length > 0 && (
          <div className="personal-turn-group personal-turn-group--agent personal-turn-group--inline-reply">
            <div className="personal-bubble-row">
              <div className="personal-bubble personal-bubble--agent personal-bubble--wide">
                {entry.prompt && <p>{entry.prompt}</p>}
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
                          c.setError(t("该轮执行已结束"));
                        }
                        return;
                      }
                      void resolveEntry(entry, opt.id);
                    },
                  }))}
                />
              </div>
              <div className="personal-whisper-actions">
                <button type="button" className="personal-whisper-btn" aria-label={t("关闭请求")} onClick={() => void cancelEntry(entry)}>
                  <CloseIcon />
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
    const question = entry.question;
    const projectId = work?.projectId ?? entry.projectId;
    const options = question?.options ?? (entry.id === latestChat?.id
      ? entry.suggestions?.map((label) => ({ id: label, label })) : undefined);
    const moreItems: DropdownMenuItem[] = [];
    if (work) {
      moreItems.push(
        { key: "detail", label: t("查看过程"), onClick: () => {
          if (entry.kind !== "result" || !entry.runId) return openSession(work.sessionId);
          setActivityId(entry.runId);
          c.openDrawerTab("activities");
        } },
        { key: "supplement", label: t("补充到这项活动"), onClick: () => supplementWork(work) },
      );
      if (entry.text) {
        moreItems.push({
          key: "excerpt",
          label: t("摘录到其他活动"),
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
              {question?.text && !entry.text.includes(question.text) && (
                <p className="personal-followup-question">{question.text}</p>
              )}
              {options?.length ? (
                <PersonalBubbleSlips
                  options={options.map(({ id, label }) => ({
                    id,
                    title: label,
                    selected: question?.selectedId === id,
                    disabled: question?.closed || !ready || !model.selectedModelId || c.sending,
                    onClick: () => {
                      if (!model.selectedModelId) return;
                      c.scroll.current = null;
                      model.keep();
                      void c.send(model.selectedModelId, model.reasoningSelection, git.prepareSubmission, {
                        text: label, replyToEntryId: entry.id,
                        ...(projectId ? { projectId } : {}),
                        ...(question ? { questionId: question.id, expectedQuestionRevision: question.revision, optionId: id } : {}),
                      }).then(focusEditor);
                    },
                  }))}
                />
              ) : null}
            </div>
            <div className="personal-whisper-actions">
                <Tooltip content={t("回复这条消息")}>
                  <button
                    type="button"
                    className="personal-whisper-btn"
                    aria-label={t("继续")}
                    onClick={() => {
                      select({ reply: { id: entry.id, title: work?.title ?? entry.text.slice(0, 24) }, ...(projectId ? { projectId } : {}) });
                      focusEditor();
                    }}
                  >
                    <ReplyIcon width={14} height={14} />
                  </button>
                </Tooltip>
                {work && entry.text && (
                  <Tooltip content={t("摘录到其他活动")}>
                    <button
                      type="button"
                      className="personal-whisper-btn"
                      aria-label={t("摘录到其他活动")}
                      onClick={() => handleExcerptFromEntry(entry)}
                    >
                      <ExcerptIcon width={14} height={14} />
                    </button>
                  </Tooltip>
                )}
                {work && <DropdownMenu
                  trigger={<MoreHorizontalIcon />}
                  triggerClassName="personal-whisper-btn"
                  triggerAriaLabel={t("回复操作 · {{title}}", { title: work.title })}
                  align="left"
                  items={moreItems}
                />}
            </div>
          </div>
        )}

        {work &&
          entry.files?.map((file) => (
            <div className="personal-bubble-row" key={file.itemId + file.path}>
              <PersonalFileBubble file={file} work={work} onOpenFile={filePreview.open} />
            </div>
          ))}
      </Fragment>
    );
  };

  const hasComposerContext = Boolean(selection.excerpt || selection.reply || target || (shared && !selection.worktree));
  const showEmptyOnboarding = nameLoaded && !entries.length && !decisions.length && !hasRunningWork;

  return (
    <ArtifactProvider value={undefined}><WebLinkProvider value={filePreview.openLink}>
      <div className={c.listOpen ? "personal-page is-drawer-open" : "personal-page"}>
        <div className="workspace-main personal-chat">
          <div className="personal-top-veil" aria-hidden="true" />
          <div className="personal-drag-strip" aria-hidden="true" />

          <button
            type="button"
            className="personal-header-companion"
            aria-label={t("{{displayName}} · 打开资料与活动", { displayName })}
            aria-hidden={c.listOpen || undefined}
            tabIndex={c.listOpen ? -1 : undefined}
            onClick={() => c.openDrawerTab("activities")}
          >
            <span className="personal-companion-avatar-ring">
              <CompanionOrb
                size="md"
                busy={hasRunningWork}
                mood={pendingApprovalCount > 0 ? "approval" : hasRunningWork ? "working" : "idle"}
              />
            </span>
            <span className="personal-header-pill">
              <span className="personal-header-name">
                <span>{displayName}</span>
                <ChevronRightTinyIcon width={11} height={11} />
              </span>
            </span>
          </button>

          <div className="personal-header-right" aria-hidden={c.listOpen || undefined}>
            <Tooltip content={pendingApprovalCount > 0 ? t("活动 · {{count}} 项待批准", { count: pendingApprovalCount }) : t("活动")}>
              <button
                ref={activityButtonRef}
                type="button"
                className="personal-capsule-btn"
                aria-label={c.attention ? t("活动 · {{attention}}", { attention: c.attention }) : t("活动")}
                aria-expanded={c.listOpen}
                aria-pressed={c.listOpen}
                tabIndex={c.listOpen ? -1 : undefined}
                onClick={() => {
                  if (c.listOpen) c.setListOpen(false);
                  else c.openDrawerTab("activities");
                }}
              >
                <ListChecksIcon width={17} height={17} />
                {pendingApprovalCount > 0 ? (
                  <span className="personal-capsule-badge" aria-hidden="true">
                    {pendingApprovalCount}
                  </span>
                ) : hasRunningWork ? (
                  <span className="personal-capsule-live-dot" aria-hidden="true" />
                ) : null}
              </button>
            </Tooltip>
          </div>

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
                      {t("查看更早消息")}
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

                {decisions.map(({ work, request }) => (
                  <PersonalPendingDecision
                    key={work.id}
                    work={work}
                    request={request}
                    ready={ready}
                    approval={page.approval}
                    approvals={page.approvals}
                    onOpenSession={openSession}
                    onOpenApprovalsTab={() => c.openDrawerTab("approvals")}
                    onRefresh={c.refresh}
                  />
                ))}

                {replies.map((entry) => {
                  const text = entry?.state === "replying" && entry.prompt?.trim() ? entry.prompt : undefined;
                  return (
                    <article key={entry?.id ?? "work"} className="personal-turn-group personal-turn-group--agent">
                      <div className="personal-bubble-row">
                        <div className="personal-bubble personal-bubble--agent">
                          {text ? (
                            <MarkdownContent content={text} isStreaming />
                          ) : (
                            <span className="personal-mini-triad" role="status" aria-label={t("思考中")}>
                              <ThinkingTriadIcon />
                            </span>
                          )}
                        </div>
                        {entry?.state === "replying" && (
                          <div className={text ? "personal-whisper-actions personal-whisper-actions--visible" : "personal-whisper-actions"}>
                            <button type="button" className="personal-whisper-chip" onClick={() => void cancelEntry(entry)}>
                              {t("停止回复")}
                            </button>
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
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
                  <span>{unread ? t("新消息") : t("回到最新")}</span>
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
                        {t("刷新")}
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
                            {t("摘录 · {{title}}", { title: byId.get(selection.excerpt.entry.workId ?? "")?.title || t("对话内容") })}
                          </div>
                          <textarea
                            aria-label={t("将要发送的摘录")}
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
                          aria-label={t("移除摘录")}
                          onClick={() => select({})}
                        >
                          <CloseIcon />
                        </button>
                      </div>
                    )}

                    {(selection.reply || target) && (
                      <div className="personal-context-chips">
                        <span className="personal-ctx-chip" title={target?.location}>
                          <span>
                            {target
                              ? t("补充到 {{personalWorkTitle}}", { personalWorkTitle: personalWorkTitle(target) })
                              : t("引用 {{title}}", { title: selection.reply?.title })}
                          </span>
                          <button
                            type="button"
                            aria-label={t("取消当前上下文")}
                            onClick={() => select({})}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    )}

                    {shared && !selection.worktree && (
                      <div className="personal-shared-hint">
                        <span>{t("这个项目还有活动正在本地运行。")}</span>
                        {project?.gitAvailable && (
                          <button
                            type="button"
                            className="personal-slip-link"
                            onClick={() => select({ ...selection, worktree: true })}
                          >
                            {t("切到独立工作树")}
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
                  placeholder={customName ? t("给 {{displayName}} 发消息…", { displayName }) : t("发消息，或直接交代想推进的事…")}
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
                  onModelChange={model.select}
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
                      c.setError(t("请选择目标活动，摘录请保留连续的原文。"));
                      c.openDrawerTab("activities");
                      return;
                    }
                    if (model.selectedModelId) {
                      c.scroll.current = null;
                      model.keep();
                      void c.send(model.selectedModelId, model.reasoningSelection, git.prepareSubmission).then(focusEditor);
                    }
                  }}
                  onCancel={() => {}}
                  personal
                  showSessionContext={Boolean(project) && !target && !selection.reply}
                  project={project ?? null}
                  projectless={!project}
                  onSelectProject={() => setPicker("draft")}
                  onLeaveProject={() => select({})}
                  executionMode={tree}
                  draftGit={selection.worktree ? git.view : undefined}
                  onExecutionModeChange={(mode) => select({ ...selection, worktree: mode === "worktree" })}
                />
              </InputContextProvider>
            </div>
          </div>

          <PersonalDrawer
            open={c.listOpen}
            activeTab={c.drawerTab}
            activityId={activityId}
            onActivityChange={setActivityId}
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
            onOpenFile={filePreview.open}
            onSupplement={supplementWork}
            onStopRun={(w) => void stopRun(w)}
            onToggleCompleted={toggleCompleted}
            onOpenAutomation={onOpenAutomation}
            onOpenMemory={() => page.settings("memory")}
            canReset={canResetPersonal}
            resetting={resetting}
            onRequestReset={() => {
              setResetError(undefined);
              resetOperationIdRef.current = undefined;
              setConfirmResetOpen(true);
            }}
          />

        <ConfirmDialog
          open={confirmResetOpen}
          title={t("清空个人助理数据？")}
          description={
            <>
              <p>
                {t("将清空所有个人助理对话记录、活动与审批记录，并重置助理名称。已设好的提醒和记忆会保留，不会影响其他普通会话、项目或磁盘上的文件。")}
              </p>
              {hasAnyActiveWork && (
                <AlertBanner tone="warning" className="personal-reset-warning">
                  {t("当前有进行中或待处理的活动，请先停止后再清理。")}
                </AlertBanner>
              )}
            </>
          }
          confirmLabel={t("清空并重置")}
          cancelLabel={t("取消")}
          isDestructive
          busy={resetting}
          error={resetError}
          onConfirm={() => void handleConfirmReset()}
          onCancel={() => {
            if (!resetting) {
              setConfirmResetOpen(false);
              setResetError(undefined);
            }
          }}
        />

        {filePreview.opened && <PersonalFilePreview opened={filePreview.opened} onClose={filePreview.close} />}

        <ProjectPicker
          open={Boolean(picker)}
          projects={projects}
          selectedProjectId={project?.id}
          onSelect={(p) => {
            if (picker && picker !== "draft") void resolveEntry(picker, "project", { projectId: p.id });
            else select({ projectId: p.id });
            setPicker(undefined);
          }}
          onCreate={() => {
            setPicker(undefined);
            page.createProject();
          }}
          onClose={() => setPicker(undefined)}
        />
      </div>
    </WebLinkProvider></ArtifactProvider>
  );
}
