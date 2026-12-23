import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalRequest } from "../../../shared/domain-contracts.js";
import type { PersonalApproval, PersonalEntry, PersonalSend, PersonalSnapshot, PersonalWork } from "../../../shared/personal.js";
import type { PersonalDrawerTab } from "../components/personal/PersonalDrawer.js";
import { workForApproval } from "../components/personal/personal-helpers.js";
import { reloadPersonalAssistantName } from "../components/personal/personal-name.js";
import type { ApprovalControllerState } from "./useApprovalController.js";
import { useInputDrafts } from "./useInputDrafts.js";
import { userFacingError } from "../session-state.js";
import { t } from "../../../shared/i18n/index.js";

export const PERSONAL = "personal";
export const active = (w: PersonalWork) =>
  ["running", "waiting_approval", "waiting_input", "queued", "waiting_agents", "finalizing"].includes(w.status);
export const needsDecision = (w: PersonalWork) =>
  w.needsCheck || w.pendingInput || w.status === "waiting_approval" || w.status === "waiting_input";

type LiveApprovals = Pick<ApprovalControllerState, "approvals" | "expiredApprovalIds">;
const NO_APPROVALS: LiveApprovals = { approvals: [], expiredApprovalIds: new Set() };

/** Works that wait for the user, each with the live request to decide on, if there is one. */
export function pendingDecisions(
  works: readonly PersonalWork[],
  live: LiveApprovals,
  saved: readonly PersonalApproval[],
): { work: PersonalWork; request: ApprovalRequest | undefined }[] {
  const requests = new Map<string, ApprovalRequest>();
  for (const request of live.approvals) {
    const work = workForApproval(request, works, saved);
    if (!work) continue;
    const current = requests.get(work.id);
    if (!current || live.expiredApprovalIds.has(current.id)) requests.set(work.id, request);
  }
  return works.flatMap((work) => {
    const request = requests.get(work.id);
    const waiting = request && !live.expiredApprovalIds.has(request.id);
    // Without a live request, the automatic reviewer is still deciding.
    const reviewing = work.status === "waiting_approval" && work.approvalMode === "auto_review" && !request;
    return waiting || (needsDecision(work) && !reviewing) ? [{ work, request }] : [];
  });
}

export function workGroup(w: PersonalWork) {
  return needsDecision(w) ? t("需要你处理") : active(w) ? t("进行中") : w.completed ? t("已完成") : t("最近结果");
}

export interface PersonalDraft {
  projectId?: string;
  reply?: { id: string; title: string };
  target?: PersonalWork;
  excerpt?: { entry: PersonalEntry; text: string };
  worktree?: boolean;
}

const empty: PersonalSnapshot = { entries: [], works: [], approvals: [] };

interface ReplyDelta {
  messageId: string;
  attemptId: string;
  offset: number;
  text: string;
}

/** Add the part of a delta that this reply does not have yet. A delta after a gap is left out. */
function withDelta(entry: PersonalEntry, delta: ReplyDelta): PersonalEntry {
  if (entry.id !== delta.messageId || entry.attemptId !== delta.attemptId || entry.state !== "replying") return entry;
  const prior = entry.prompt ?? "";
  const known = prior.length - delta.offset;
  return known >= 0 && known < delta.text.length ? { ...entry, prompt: prior + delta.text.slice(known) } : entry;
}

export function usePersonal(
  ready: boolean,
  open: boolean,
  live: LiveApprovals = NO_APPROVALS,
  onReset?: (sessionIds: string[]) => void,
) {
  const [snapshot, setSnapshot] = useState(empty);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [selection, select] = useState<PersonalDraft>({});
  const drafts = useInputDrafts(open ? PERSONAL : undefined, ready);
  const scroll = useRef<number | null>(null);
  const sendingLock = useRef(false);
  const retry = useRef<PersonalSend | undefined>(undefined);
  const refresh = useRef<() => void>(() => {});
  const [listOpen, setListOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<PersonalDrawerTab>("activities");
  const [loadingMore, setLoadingMore] = useState(false);
  const includeFiles = open && listOpen && drawerTab === "artifacts";
  const sessionIds = useMemo(() => new Set(snapshot.works.map((w) => w.sessionId)), [snapshot.works]);
  const known = useRef(sessionIds);
  const pages = useRef(1);
  known.current = sessionIds;
  const decisions = useMemo(
    () => pendingDecisions(snapshot.works, live, snapshot.approvals ?? []),
    [snapshot.works, snapshot.approvals, live.approvals, live.expiredApprovalIds],
  );

  useEffect(() => {
    if (ready) void reloadPersonalAssistantName();
  }, [ready]);

  const toggleDrawerTab = useCallback((tab: PersonalDrawerTab) => {
    setListOpen((wasOpen) => {
      if (wasOpen && drawerTab === tab) return false;
      return true;
    });
    setDrawerTab(tab);
  }, [drawerTab]);

  const openDrawerTab = useCallback((tab: PersonalDrawerTab) => {
    setDrawerTab(tab);
    setListOpen(true);
  }, []);

  useEffect(() => {
    if (!ready || !window.eidosRuntime?.personal) return;
    let disposed = false;
    let dirty = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Reply text that arrives during a read may be missing from its result.
    let late: ReplyDelta[] = [];
    const load = async () => {
      if (running || disposed) return;
      running = true;
      do {
        dirty = false;
        late = [];
        try {
          const next = await window.eidosRuntime.personal("personal/read", { view: open ? "chat" : "work", includeFiles });
          while (!disposed && next.workBefore) {
            const page = await window.eidosRuntime.personal("personal/read", {
              view: "work", workBefore: next.workBefore, includeFiles,
            });
            next.works.push(...page.works);
            next.workBefore = page.workBefore ?? null;
          }
          // Older rows can still carry pending decisions. Refresh loaded pages only.
          for (let page = 1; open && page < pages.current && next.before && !disposed; page++) {
            const earlier = await window.eidosRuntime.personal("personal/read", { before: next.before, includeFiles: false });
            next.entries = [...earlier.entries, ...next.entries];
            next.before = earlier.before ?? null;
          }
          if (!disposed) {
            const missed = late;
            setSnapshot((prev) => {
              const approvals = next.approvals ?? prev.approvals ?? [];
              if (!open) return { ...prev, works: next.works, approvals };
              // Keep any deltas received while this snapshot was in flight.
              const entries = next.entries.map((read) => {
                if (read.state !== "replying") return read;
                const e = missed.reduce(withDelta, read);
                const prior = prev.entries.find((p) => p.attemptId === e.attemptId && p.state === "replying");
                return prior && (prior.prompt?.length ?? 0) > (e.prompt?.length ?? 0) ? prior : e;
              });
              return { ...next, entries, approvals };
            });
          }
        } catch (cause) {
          if (!disposed) setError(userFacingError(cause));
        }
      } while (!disposed && dirty);
      running = false;
    };
    const update = () => {
      dirty = true;
      if (!running && !timer)
        timer = setTimeout(() => {
          timer = undefined;
          void load();
        }, 30);
    };
    refresh.current = update;
    const offsets = new Map<string, number>();
    const unsubscribe = window.eidosRuntime.onNotification((event) => {
      if (event.method === "personal/changed") {
        offsets.delete(event.params.id);
        update();
      }
      if (open && event.method === "personal/replyDelta") {
        const { messageId, attemptId, offset, text } = event.params;
        if ((offsets.get(messageId) ?? 0) !== offset) update();
        offsets.set(messageId, offset + text.length);
        const delta = { messageId, attemptId, offset, text };
        if (running) late.push(delta);
        setSnapshot((prev) => ({ ...prev, entries: prev.entries.map((e) => withDelta(e, delta)) }));
      }
      if (
        (event.method === "item/completed" || event.method === "run/updated" || event.method === "run/completed") &&
        known.current.has(event.params.sessionId)
      )
        update();
    });
    window.addEventListener("focus", update);
    void load();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      refresh.current = () => {};
      unsubscribe?.();
      window.removeEventListener("focus", update);
    };
  }, [ready, open, includeFiles]);

  // Runtime links a helper's request to its work. Read that link when a request arrives.
  const requestIds = live.approvals.map((request) => request.id).join();
  useEffect(() => {
    if (requestIds && known.current.size) refresh.current();
  }, [requestIds]);

  const act = useCallback(async (task: () => Promise<unknown>) => {
    setError("");
    try {
      await task();
      return true;
    } catch (cause) {
      setError(userFacingError(cause));
      return false;
    } finally {
      refresh.current();
    }
  }, []);

  async function send(
    modelId: string,
    reasoning: PersonalSend["reasoningSelection"],
    git: () => Promise<{ baseRef?: string; includeLocalChanges?: boolean }>,
    suggestion?: Pick<PersonalSend, "text" | "replyToEntryId" | "questionId" | "expectedQuestionRevision" | "optionId" | "projectId">,
  ) {
    const draft = suggestion ? { text: suggestion.text, references: [] } : drafts.values.current[PERSONAL];
    // A suggested reply is plain chat input. Never borrow permissions, files or a target from a separate draft.
    const context: PersonalDraft = suggestion ? {} : selection;
    if (!draft || sendingLock.current || !ready) return;
    sendingLock.current = true;
    setSending(true);
    try {
      await act(async () => {
        const work = context.target;
        const projectId = suggestion?.projectId ?? context.projectId;
        const replyToEntryId = suggestion?.replyToEntryId ?? context.reply?.id;
        const previous = retry.current;
        const visibleThroughSeq = snapshot.entries.at(-1)?.seq ?? 0;
        const envelope: PersonalSend = {
          operationId: previous?.operationId ?? crypto.randomUUID(),
          text: draft.text,
          visibleThroughSeq: previous?.visibleThroughSeq ?? visibleThroughSeq,
          ...(suggestion?.questionId ? {
            questionId: suggestion.questionId,
            expectedQuestionRevision: suggestion.expectedQuestionRevision!,
            optionId: suggestion.optionId!,
          } : {}),
          referenceIds: draft.references.map((ref) => ref.id),
          modelId,
          ...(reasoning ? { reasoningSelection: reasoning } : {}),
          intent: work ? "follow" : context.worktree ? "new" : "auto",
          approvalMode: "auto_review",
          ...(work ? { targetWorkId: work.id, expectedRevision: work.revision } : {}),
          ...(replyToEntryId ? { replyToEntryId } : {}),
          ...(context.excerpt ? { sourceEntryId: context.excerpt.entry.id, excerpt: context.excerpt.text } : {}),
          ...(projectId ? { projectId } : {}),
          ...(context.worktree ? { executionMode: "worktree", ...(await git()) } : {}),
        };
        // A lost receipt can be followed by a refresh containing our own message.
        // Retry the original visibility boundary with the original operation.
        if (previous && JSON.stringify(previous) !== JSON.stringify(envelope)) {
          envelope.operationId = crypto.randomUUID();
          envelope.visibleThroughSeq = visibleThroughSeq;
        }
        retry.current = envelope;
        await window.eidosRuntime.personal("personal/send", envelope);
        retry.current = undefined;
        if (drafts.values.current[PERSONAL] === draft) {
          drafts.update(PERSONAL, () => ({ text: "", references: [] }));
          select((previous) => (previous === selection ? {} : previous));
        }
      });
    } finally {
      sendingLock.current = false;
      setSending(false);
    }
  }

  const loadMore = async () => {
    const before = snapshot.before;
    if (!before || loadingMore) return;
    setLoadingMore(true);
    await act(async () => {
      const page = await window.eidosRuntime.personal("personal/read", { before, includeFiles: false });
      pages.current++;
      setSnapshot((prev) =>
        prev.before !== before
          ? prev
          : {
              ...prev,
              entries: [...page.entries, ...prev.entries],
              before: page.before ?? null,
            },
      );
    });
    setLoadingMore(false);
  };

  const reset = useCallback(async (operationId: string) => {
    setError("");
    const removed = [...known.current];
    await window.eidosRuntime.personal("personal/reset", { operationId });
    onReset?.(removed);
    pages.current = 1;
    retry.current = undefined;
    scroll.current = null;
    setSnapshot(empty);
    select({});
    drafts.update(PERSONAL, () => ({ text: "", references: [] }));
    setListOpen(false);
    refresh.current();
  }, [drafts, onReset]);

  return {
    snapshot,
    error,
    setError,
    sending,
    send,
    reset,
    scroll,
    selection,
    select,
    drafts,
    act,
    sessionIds,
    listOpen,
    setListOpen,
    drawerTab,
    setDrawerTab,
    toggleDrawerTab,
    openDrawerTab,
    loadMore,
    loadingMore,
    refresh: () => refresh.current(),
    decisions,
    attention: decisions.length,
  };
}
