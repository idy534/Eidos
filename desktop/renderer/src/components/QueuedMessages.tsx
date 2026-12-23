import { useEffect, useRef, useState } from "react";
import { formatInlineReferencesAsPlainText } from "../../../shared/inline-references.js";
import type { QueuedMessage as QueuedMessageData, QueuedRunChange } from "../../../shared/queued-runs.js";
import { userFacingError } from "../session-state.js";
import { useQueuedMessages } from "../app/useQueuedMessages.js";
import { EditIcon, MessageQueueIcon, SteerIcon, TrashIcon } from "./MenuIcons.js";
import { ToastContainer } from "./ToastContainer.js";
import { Tooltip } from "./Tooltip.js";
import { Button } from "./Button.js";
import { t } from "../../../shared/i18n/index.js";

export interface QueuedMessagesProps {
  sessionId: string;
  ready: boolean;
  activeRunId?: string | undefined;
  /** A Run waiting for background commands takes the next message as steering at once. */
  autoSteerRunId?: string | undefined;
  onChanged: (change: QueuedRunChange) => void;
  onRefresh: () => void;
}

export function QueuedMessages({ sessionId, ready, activeRunId, autoSteerRunId, onChanged, onRefresh }: QueuedMessagesProps) {
  const queue = useQueuedMessages(sessionId, ready);
  const steered = useRef(new Set<string>());
  const latest = useRef({ queue, onChanged });
  latest.current = { queue, onChanged };
  const next = queue.items[0];
  useEffect(() => {
    if (!ready || !autoSteerRunId || !next || steered.current.has(next.runId)) return;
    steered.current.add(next.runId);
    void window.eidosRuntime.steerQueuedRun({
      sessionId: next.sessionId, runId: next.runId, expectedUserInput: next.userInput,
      operationId: crypto.randomUUID(), targetRunId: autoSteerRunId,
    }).then((response) => {
      latest.current.queue.project(response.change);
      latest.current.onChanged(response.change);
    }).catch(() => {
      // The message stays queued and is sent when the Run ends.
      void latest.current.queue.refresh();
    });
  }, [ready, autoSteerRunId, next]);
  if (!queue.items.length && !queue.error) return null;
  return (
    <>
      {queue.error && (
        <ToastContainer
          toasts={[{
            id: `queued-message-queue-error-${queue.error}`,
            message: queue.error,
            type: "error",
            duration: 4000,
          }]}
        />
      )}
      {queue.items.length > 0 && (
        // The glass sits on a shell that does not scroll; only the list inside it scrolls, so the blur
        // covers every row.
        <div className="queued-messages">
        <ol className="queued-messages__list" aria-label={t("待发送消息")}>
          <li role="presentation" className="queued-message-heading">
            <span>{t("待发送消息 · {{count}}{{value}}", { count: queue.items.length, value: queue.nextSequence != null ? "+" : "" })}</span>
            <span>{t("当前任务结束后依次发送")}</span>
          </li>
          {queue.items.map((message, index) => (
            <QueuedMessage key={message.runId} message={message} position={index + 1} ready={ready} activeRunId={activeRunId}
              onChanged={(change) => { queue.project(change); onChanged(change); }}
              onRefresh={() => { void queue.refresh(); onRefresh(); }} />
          ))}
          {queue.nextSequence != null && <li className="queued-message-more"><Button size="small" disabled={queue.loading} onClick={() => void queue.refresh(queue.nextSequence!)}>{t("加载更多")}</Button></li>}
        </ol>
        </div>
      )}
    </>
  );
}

function QueuedMessage({ message, position, ready, activeRunId, onChanged, onRefresh }: {
  message: QueuedMessageData; position: number;
} & Pick<QueuedMessagesProps, "ready" | "activeRunId" | "onChanged" | "onRefresh">) {
  const text = message.userInput;
  const references = message.references;
  const [edit, setEdit] = useState<{ original: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const lock = useRef(false);
  const plainPreview = formatInlineReferencesAsPlainText(text).trim();
  const preview = plainPreview || references.map((reference) => reference.label).join(t("、")) || t("引用消息");

  async function change(kind: "updated" | "deleted" | "steered") {
    if (lock.current || !ready) return;
    if (kind === "updated" && (!edit || (!edit.text.trim() && !references.length))) return;
    if (kind === "steered" && (!activeRunId || edit)) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    const request = {
      sessionId: message.sessionId, runId: message.runId,
      expectedUserInput: edit?.original ?? text, operationId: crypto.randomUUID(),
    };
    try {
      const response = kind === "steered"
        ? await window.eidosRuntime.steerQueuedRun({ ...request, targetRunId: activeRunId! })
        : kind === "deleted"
        ? await window.eidosRuntime.deleteQueuedRun(request)
        : await window.eidosRuntime.updateQueuedRun({ ...request, userInput: edit!.text.trim() });
      onChanged(response.change);
      setEdit(undefined);
    } catch (cause) {
      setError(userFacingError(cause));
      onRefresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <li className="queued-message">
      <div className="queued-message-row">
        <span className="queued-message-position" title={t("第 {{position}} 条待发送消息", { position })}>
          <MessageQueueIcon />
          <span className="sr-only">{t("第 {{position}} 条待发送消息", { position })}</span>
        </span>
        <button type="button" className="queued-message-preview" title={preview}
          aria-label={t("编辑第 {{position}} 条排队消息：{{preview}}", { position, preview })}
          disabled={!ready || busy}
          onClick={() => { setEdit({ original: text, text }); setError(undefined); }}>
          {preview}
        </button>
        <div className="queued-message-actions">
          <Tooltip content={t("引导当前任务")}>
            <button type="button" aria-label={t("将第 {{position}} 条排队消息用于引导当前任务", { position })}
              disabled={!ready || busy || !activeRunId || !!edit} onClick={() => void change("steered")}>
              <SteerIcon />
            </button>
          </Tooltip>
          <Tooltip content={t("编辑")}>
            <button type="button" aria-label={t("编辑第 {{position}} 条排队消息", { position })}
              disabled={!ready || busy}
              onClick={() => { setEdit({ original: text, text }); setError(undefined); }}>
              <EditIcon /><span>{t("编辑")}</span>
            </button>
          </Tooltip>
          <Tooltip content={t("删除")}>
            <button type="button" aria-label={t("删除第 {{position}} 条排队消息", { position })}
              disabled={!ready || busy} onClick={() => void change("deleted")}>
              <TrashIcon />
            </button>
          </Tooltip>
        </div>
      </div>
      {edit && (
        <form className="queued-message-editor" onSubmit={(event) => { event.preventDefault(); if (!busy) void change("updated"); }}>
          <textarea aria-label={t("编辑第 {{position}} 条排队消息内容", { position })} autoFocus value={edit.text}
            maxLength={65536} disabled={!ready || busy}
            onChange={(event) => setEdit({ ...edit, text: event.target.value })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && !busy) { event.preventDefault(); setEdit(undefined); }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault(); event.currentTarget.form?.requestSubmit();
              }
            }} />
          {references.length > 0 && <p className="queued-message-references">{t("引用：{{map}}", { map: references.map((reference) => reference.label).join(t("、")) })}</p>}
          <div className="queued-message-editor-actions">
            <Button variant="secondary" size="small" type="button" disabled={busy} onClick={() => setEdit(undefined)}>{t("取消")}</Button>
            <Button variant="primary" size="small" type="submit" disabled={!ready || busy || (!edit.text.trim() && !references.length)}>
              {busy ? t("保存中…") : t("保存")}
            </Button>
          </div>
        </form>
      )}
      {error && (
        <ToastContainer
          toasts={[{
            id: `queued-message-error-${error}`,
            message: error,
            type: "error",
            duration: 4000,
          }]}
          onDismiss={() => setError(undefined)}
        />
      )}
    </li>
  );
}
