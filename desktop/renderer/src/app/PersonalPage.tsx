import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PersonalEntry, PersonalWork, PersonalFile } from "../../../shared/personal.js";
import type { Project, Run, Session } from "../contracts.js";
import { removeInlineReferenceTokenById } from "../../../shared/inline-references.js";
import { ApprovalComposer } from "../components/ApprovalComposer.js";
import { ClarificationComposer } from "../components/ClarificationComposer.js";
import { Composer } from "../components/Composer.js";
import { InputContextProvider } from "../components/InputContext.js";
import { ArtifactProvider } from "../components/ArtifactContext.js";
import { ProjectPicker } from "../components/ProjectPicker.js";
import { Button } from "../components/Button.js";
import { Select } from "../components/Select.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { DropdownMenu } from "../components/DropdownMenu.js";
import { MoreHorizontalIcon } from "../components/MenuIcons.js";
import { EidosMark } from "../components/EidosMark.js";
import { pathBasename } from "../platform.js";
import type { ApprovalControllerActions, ApprovalControllerState } from "./useApprovalController.js";
import type { ModelControllerActions, ModelControllerState } from "./useModelController.js";
import { usePlanningState } from "./usePlanningState.js";
import { useDraftGit } from "./useDraftGit.js";
import { active, needsDecision, PERSONAL, workGroup, type usePersonal } from "./usePersonal.js";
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
  settings: (section?: string) => void;
  modelSettings: () => void;
  createProject: () => void;
}

const statuses: Record<string, string> = {
  running: "进行中",
  queued: "排队中",
  waiting_input: "需要回答",
  waiting_approval: "需要审批",
  finalizing: "收尾中",
  succeeded: "已有结果",
  interrupted: "已中断",
  canceled: "已停止",
  stopped: "已停止",
  failed: "失败",
  waiting_agents: "等待协作",
  new: "准备中",
};
const access = { manual: "请求审批", auto_review: "替我审批", full_access: "完全访问" };
const status = (w: PersonalWork) => (w.needsCheck ? "需要核对" : w.completed ? "已完成" : statuses[w.status]);
const title = (w: PersonalWork) => [w.title, w.project, w.worktree ? "工作树" : null].filter(Boolean).join(" · ");

function PendingDecision({ work, page }: { work: PersonalWork; page: Props }) {
  const { approval, approvals, ready } = page;
  const request = approval.approvals.find((item) => item.runId === work.runId);
  const [run, setRun] = useState<Run>();
  const question = usePlanningState(work.status === "waiting_input" ? work.sessionId : undefined, ready);
  useEffect(() => {
    if (!ready || !request) return;
    let live = true;
    void window.eidosRuntime.readSession(work.sessionId, { itemLimit: 1 }).then(
      (s) => {
        if (live) setRun(s.runs.find((r) => r.id === request.runId));
      },
      () => {
        if (live) setRun(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [request, ready, work.sessionId]);
  return (
    <section className="personal-decision">
      <button className="personal-link" onClick={() => page.openSession(work.sessionId)}>
        {title(work)} · {status(work)}
      </button>
      {ready && run?.id === work.runId && run && request && work.status === "waiting_approval" ? (
        <ApprovalComposer
          key={request.id}
          run={run}
          approval={request}
          respondingApprovalIds={approval.respondingApprovalIds}
          respondingKindByApprovalId={approval.respondingKindByApprovalId}
          expiredApprovalIds={approval.expiredApprovalIds}
          errorsByApprovalId={approval.errorsByApprovalId}
          onApprove={(r) => void approvals.approve(r)}
          onReject={(r, feedback) => void approvals.reject(r, feedback)}
        />
      ) : question.pendingQuestion ? (
        <ClarificationComposer
          key={question.pendingQuestion.id}
          request={question.pendingQuestion}
          ready={ready}
          onSaved={() => {
            question.refresh();
            page.controller.refresh();
          }}
        />
      ) : (
        <Button size="small" variant="secondary" onClick={() => page.openSession(work.sessionId)}>
          查看过程
        </Button>
      )}
    </section>
  );
}

function receipt(e: PersonalEntry, w?: PersonalWork) {
  if (e.state === "sent") {
    if (e.delivery === "canceled") return "本轮结束前未生效";
    if (e.delivery === "injected") return "已纳入本轮";
    if (e.delivery === "pending") return "已投递";
    if (w?.status === "queued") return "已排队";
    return w?.runId === e.runId && w ? status(w) : "已投递";
  }
  return (
    e.prompt ||
    (
      { pending: "正在判断…", preparing: "准备中…", replying: "正在回复…", canceled: "已停止" } as Record<
        string,
        string
      >
    )[e.state ?? ""]
  );
}

function FileLink({ file, work, open }: { file: PersonalFile; work: PersonalWork; open: Props["openSession"] }) {
  return (
    <button className="personal-file" title={file.path} onClick={() => open(work.sessionId, file)}>
      <svg
        aria-hidden="true"
        width="17"
        height="18"
        viewBox="0 0 18 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      >
        <path d="M3 2h7l5 5v11H3zM10 2v5h5M6 11h6M6 14h5" />
      </svg>
      {file.title || pathBasename(file.path)}
    </button>
  );
}

export function PersonalPage(page: Props) {
  const { controller: c, projects, openSession, model, models, ready } = page;
  const {
    snapshot: { works, entries, before },
    drafts,
    selection,
    select,
    act,
  } = c;
  const [picker, setPicker] = useState<PersonalEntry | "draft">();
  const [redirect, setRedirect] = useState<string>();
  const [stopping, setStopping] = useState(new Set<string>());
  const [unread, setUnread] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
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
  const shared = project && page.sessions.some((s) => s.project?.id === project.id && !s.worktree && s.activeRunStatus);
  const byId = new Map(works.map((w) => [w.id, w]));
  const decisions = works.filter(needsDecision);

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
    } else if (c.scroll.current === null) el.scrollTop = el.scrollHeight;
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
        listButton.current?.focus();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [c.listOpen, picker]);
  const focus = () => {
    if (window.innerWidth <= 1180) c.setListOpen(false);
    requestAnimationFrame(() => editor.current?.focus());
  };
  const stopRun = async (w: PersonalWork) => {
    const runId = w.runId;
    if (!runId || stopping.has(runId)) return;
    setStopping((prev) => new Set(prev).add(runId));
    const done = await act(() => window.eidosRuntime.cancelRun(runId));
    setStopping((prev) => {
      const next = new Set(prev);
      next.delete(runId);
      return next;
    });
    return done;
  };
  const cancel = (e: PersonalEntry) =>
    act(() =>
      window.eidosRuntime.personal("personal/cancel", {
        operationId: crypto.randomUUID(),
        messageId: e.id,
        attemptId: e.attemptId!,
      }),
    );
  const resolve = (e: PersonalEntry, choiceId: string, extra: { workId?: string; projectId?: string } = {}) =>
    act(() =>
      window.eidosRuntime.personal("personal/resolve", {
        operationId: crypto.randomUUID(),
        messageId: e.id,
        expectedRevision: e.revision!,
        choiceId,
        ...extra,
      }),
    );
  const supplement = (w: PersonalWork) => {
    select((s) => ({ target: w, ...(s.excerpt ? { excerpt: s.excerpt } : {}) }));
    focus();
  };
  const control = (w: PersonalWork) =>
    active(w) &&
    w.runId && (
      <Button size="small" variant="ghost" disabled={!ready || stopping.has(w.runId)} onClick={() => void stopRun(w)}>
        {stopping.has(w.runId) ? "正在停止" : "停止本轮"}
      </Button>
    );

  function renderEntry(e: PersonalEntry) {
    const w = e.workId ? byId.get(e.workId) : undefined;
    const isUser = e.kind === "user";
    const pending = ["choice", "pending", "held", "failed", "replying", "preparing"].includes(e.state ?? "");
    const stateText = receipt(e, w);
    const excerpt = (text: string) => {
      select({ excerpt: { entry: e, text: text.slice(0, 8000) } });
      c.setListOpen(true);
      setRedirect(undefined);
    };
    return (
      <article className={"personal-entry personal-" + e.kind} key={e.id} data-entry={e.id}>
        {isUser ? (
          <>
            {e.excerpt && <blockquote>{e.excerpt}</blockquote>}
            <div className="personal-bubble">
              {e.text}
              {e.attachments?.map((a) => (
                <small key={a}>{a}</small>
              ))}
            </div>
          </>
        ) : (
          <>
            {w && (
              <button className="personal-link" onClick={() => openSession(w.sessionId)}>
                {title(w)}
              </button>
            )}
            {e.text && <MarkdownContent content={e.text} />}
            {w && e.files?.map((f) => <FileLink key={f.itemId + f.path} file={f} work={w} open={openSession} />)}
            {w && (
              <div className="personal-actions">
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => {
                    select({ reply: { id: e.id, title: w.title } });
                    focus();
                  }}
                >
                  继续
                </Button>
                <Button size="small" variant="ghost" onClick={() => openSession(w.sessionId)}>
                  查看过程
                </Button>
                {e.text && (
                  <Button size="small" variant="ghost" onClick={() => excerpt(e.text)}>
                    摘录到其他工作
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {isUser && (
          <div className="personal-actions">
            {w && e.state !== "answered" && (
              <button className="personal-link" title={w.location} onClick={() => openSession(w.sessionId)}>
                {title(w)}
              </button>
            )}
            {e.state !== "replying" && <span>{stateText}</span>}
            {e.state === "failed" && !w && (
              <Button size="small" variant="secondary" onClick={() => void resolve(e, "new")}>
                新工作
              </Button>
            )}
            {e.state === "failed" && (
              <Button size="small" variant="secondary" onClick={() => void resolve(e, "retry")}>
                重试
              </Button>
            )}
            {e.choices?.map((opt) => (
              <Button
                key={opt.id}
                size="small"
                variant="secondary"
                onClick={async () => {
                  if (opt.id === "project") return setPicker(e);
                  if (opt.id.startsWith("stop:")) {
                    const work = byId.get(opt.workId ?? "");
                    if (work && work.runId === opt.runId && active(work)) {
                      if (await stopRun(work)) await cancel(e);
                    } else c.setError("该轮执行已结束");
                    return;
                  }
                  await resolve(e, opt.id);
                }}
              >
                {opt.label}
              </Button>
            ))}
            {pending && (
              <Button size="small" variant="ghost" onClick={() => void cancel(e)}>
                {e.state === "replying" ? "停止回复" : e.state === "held" ? "撤回补充" : "取消"}
              </Button>
            )}
            {e.state === "sent" && w && (
              <DropdownMenu
                trigger={<MoreHorizontalIcon />}
                triggerAriaLabel={"消息操作 · " + w.title}
                align="right"
                items={[
                  { key: "forward", label: "重新交办", onClick: () => setRedirect(e.id) },
                  { key: "detail", label: "查看过程", onClick: () => openSession(w.sessionId) },
                ]}
              />
            )}
            {["choice", "pending", "held", "failed"].includes(e.state ?? "") && (
              <Button size="small" variant="ghost" onClick={() => setRedirect(redirect === e.id ? undefined : e.id)}>
                改投
              </Button>
            )}
            {w && e.state === "sent" && w.runId === e.runId && lastForRun.get(w.id) === e.id && (
              <>
                {active(w) && (
                  <Button size="small" variant="ghost" onClick={() => supplement(w)}>
                    补充
                  </Button>
                )}
                {control(w)}
              </>
            )}
            {e.delivery === "canceled" && (
              <Button
                variant="secondary"
                size="small"
                onClick={() => {
                  if (draft.text || draft.references.length) {
                    c.setError("输入框里还有草稿，请先处理后再继续。");
                    return;
                  }
                  if (w) supplement(w);
                  drafts.update(PERSONAL, (d) => ({ ...d, text: e.text }));
                }}
              >
                继续一轮
              </Button>
            )}
          </div>
        )}
        {e.state === "replying" && (
          <div className="personal-stream">
            <MarkdownContent content={stateText || ""} isStreaming />
          </div>
        )}
        {isUser && redirect === e.id && (
          <div className="personal-actions">
            {e.state === "sent" && <span>原执行不会自动撤销。</span>}
            <Select
              aria-label="选择工作"
              value=""
              onChange={(event) => {
                const work = byId.get(event.target.value);
                if (!work) return;
                if (e.state === "sent") {
                  if (draft.text || draft.references.length) {
                    c.setError("输入框里还有草稿，请先处理后再重新交办。");
                    return;
                  }
                  supplement(work);
                  drafts.update(PERSONAL, (d) => ({ ...d, text: e.text }));
                } else void resolve(e, "redirect", { workId: work.id });
                setRedirect(undefined);
              }}
            >
              <option value="">选择工作</option>
              {works.map((x) => (
                <option key={x.id} value={x.id}>
                  {title(x)} · {access[x.approvalMode]}
                </option>
              ))}
            </Select>
          </div>
        )}
      </article>
    );
  }
  const lastForRun = new Map(entries.filter((e) => e.workId && e.state === "sent").map((e) => [e.workId, e.id]));

  const row = (w: PersonalWork) => (
    <div className="personal-work" key={w.id}>
      <button
        className="personal-work-open"
        aria-label={title(w) + " " + status(w)}
        onClick={() => openSession(w.sessionId)}
        title={w.location}
      >
        <strong>{w.title}</strong>
        <small>{[status(w), w.project, w.worktree ? "工作树" : undefined].filter(Boolean).join(" · ")}</small>
      </button>
      <div className="personal-actions">
        <Button size="small" variant="ghost" onClick={() => supplement(w)}>
          {selection.excerpt ? "带到这里" : "补充"}
        </Button>
        {control(w)}
        {!active(w) && !needsDecision(w) && (
          <Button
            size="small"
            variant="ghost"
            onClick={() =>
              void act(() =>
                window.eidosRuntime.personal("personal/setCompleted", {
                  operationId: crypto.randomUUID(),
                  workId: w.id,
                  expectedRevision: w.revision,
                  completed: !w.completed,
                }),
              )
            }
          >
            {w.completed ? "重新打开" : "标记完成"}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <ArtifactProvider value={undefined}>
      <div className="personal-page">
        <header className="workspace-header personal-header">
          <strong>个人助理</strong>
          <Button
            ref={listButton}
            variant="ghost"
            size="small"
            aria-expanded={c.listOpen}
            onClick={() => c.setListOpen(!c.listOpen)}
          >
            工作{c.attention ? " · " + c.attention : ""}
          </Button>
        </header>
        <div className="personal-body">
          <div className="workspace-main personal-chat">
            <div
              className="personal-feed"
              ref={feed}
              onScroll={(event) => {
                const el = event.currentTarget;
                const end = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                c.scroll.current = end ? null : el.scrollTop;
                if (end) setUnread(false);
              }}
            >
              <div className="personal-column">
                {before && (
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
                )}
                {!entries.length && !decisions.length && (
                  <div className="personal-empty">
                    <EidosMark variant="glyph" />
                    <h2>今天想做什么？</h2>
                  </div>
                )}
                {entries.map(renderEntry)}
                {decisions.map((w) => (
                  <PendingDecision key={w.id} work={w} page={page} />
                ))}
              </div>
            </div>
            <div className="personal-column personal-controls">
              {unread && (
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => {
                    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
                    c.scroll.current = null;
                    setUnread(false);
                  }}
                >
                  ↓ 新消息
                </Button>
              )}
              {(c.error || drafts.error) && (
                <div role="alert">
                  {c.error || drafts.error}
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
                </div>
              )}
              {selection.excerpt && (
                <div className="personal-excerpt">
                  <span>摘录 · {byId.get(selection.excerpt.entry.workId ?? "")?.title}</span>
                  <textarea
                    aria-label="将要发送的摘录"
                    value={selection.excerpt.text}
                    onChange={(evt) => {
                      const text = evt.target.value;
                      select({ ...selection, excerpt: { entry: selection.excerpt!.entry, text } });
                    }}
                  />
                  <Button variant="ghost" size="small" onClick={() => select({})}>
                    移除
                  </Button>
                </div>
              )}
              {(selection.reply || target || selection.newWork) && (
                <div className="personal-actions">
                  <Button size="small" variant="secondary" onClick={() => select({})} title={target?.location}>
                    {target
                      ? "补充到 " + title(target) + " · " + access[target.approvalMode]
                      : selection.reply
                        ? "引用 " + selection.reply.title
                        : "新工作"}{" "}
                    ×
                  </Button>
                </div>
              )}
              {shared && !selection.worktree && (
                <small>这个项目还有工作正在本地运行。{project?.gitAvailable && "并行修改时可选独立工作树。"}</small>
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
                    c.setError("请选择目标工作，摘录请保留连续的原文。");
                    c.setListOpen(true);
                    return;
                  }
                  if (model.selectedModelId) {
                    c.scroll.current = null;
                    void c.send(model.selectedModelId, model.reasoningSelection, git.prepareSubmission).then(focus);
                  }
                }}
                onCancel={() => {}}
                onNewPersonalWork={() => select({ newWork: true })}
                approvalMode={selection.mode ?? "manual"}
                onApprovalModeChange={target ? undefined : (mode) => select({ ...selection, mode })}
                showSessionContext={!target && !selection.reply}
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
          {c.listOpen && (
            <>
              <button aria-label="关闭工作列表" className="personal-scrim" onClick={() => c.setListOpen(false)} />
              <aside className="personal-list" aria-label="工作列表">
                <div className="personal-actions">
                  <strong>工作</strong>
                  <Button variant="ghost" size="small" aria-label="收起工作" onClick={() => c.setListOpen(false)}>
                    ×
                  </Button>
                </div>
                {!works.length && <p>还没有工作</p>}
                {["需要你处理", "进行中", "最近结果", "已完成"].map((group) => {
                  const items = works.filter((w) => workGroup(w) === group);
                  if (!items.length) return null;
                  return group === "已完成" ? (
                    <details key={group}>
                      <summary>{group}</summary>
                      {items.map(row)}
                    </details>
                  ) : (
                    <section key={group}>
                      <h3>{group}</h3>
                      {items.map(row)}
                    </section>
                  );
                })}
              </aside>
            </>
          )}
        </div>
        <ProjectPicker
          open={Boolean(picker)}
          projects={projects}
          selectedProjectId={project?.id}
          onSelect={(p) => {
            if (picker && picker !== "draft") void resolve(picker, "project", { projectId: p.id });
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
