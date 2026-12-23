import { useEffect, useRef, useState } from "react";
import type { MemoryReadResult } from "../../../../shared/memory.generated.js";
import { Button } from "../Button.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { MarkdownEditor } from "../MarkdownEditor.js";
import { StatusBadge } from "../StatusBadge.js";
import { Select } from "../Select.js";
import type { MemoryScopeChoice } from "./useMemoryDocuments.js";
import { t, uiLocale } from "../../../../shared/i18n/index.js";

export function MemoryNoteEditor({
  projectId,
  scope,
  path,
  generation,
  onSaved,
  onSelect,
  onDirty,
  onOpenSource,
  onShowToast,
}: {
  projectId: string | undefined;
  scope: MemoryScopeChoice;
  path: string | null;
  generation: number;
  onSaved: (path: string) => void;
  onSelect: (path: string) => void;
  onDirty: (dirty: boolean) => void;
  onOpenSource?: ((id: string) => void) | undefined;
  onShowToast?: ((message: string, type: "success" | "info" | "error") => void) | undefined;
}) {
  const [read, setRead] = useState<MemoryReadResult>();
  const [draft, setDraft] = useState({ path: "", summary: "", content: "" });
  const [editing, setEditing] = useState(path === null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(path !== null);
  const [deleting, setDeleting] = useState(false);
  const [revision, setRevision] = useState<number | undefined>();
  const [reload, setReload] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    setHistoryOpen(false);
  }, [path]);

  useEffect(() => {
    if (!historyOpen) return;
    function handleClickOutside(event: MouseEvent) {
      if (historyRef.current && !historyRef.current.contains(event.target as Node)) {
        setHistoryOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setHistoryOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [historyOpen]);

  const dirty =
    editing &&
    (draft.content !== (read?.content ?? "") ||
      draft.summary !== (read?.document?.summary ?? "") ||
      (path === null && draft.path !== ""));
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    onDirty(dirty || busy);
  }, [dirty, busy, onDirty]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (path === null || dirtyRef.current) return;
    let active = true;
    setLoading(true);
    setRead(undefined);

    async function load() {
      let result: MemoryReadResult | undefined;
      let content = "";
      let offset = 0;
      for (let page = 0; page < 10; page++) {
        const value = await window.eidosRuntime.memory("memory/read", {
          projectId: projectId ?? null,
          scope,
          path: path!,
          offset,
          limit: 16384,
          revision: result?.revision ?? revision ?? null,
        });
        result ??= value;
        content += value.content;
        if (value.nextOffset == null) return { ...result, content };
        if (value.nextOffset <= offset) throw new Error(t("记忆分页无效。"));
        offset = value.nextOffset;
      }
      throw new Error(t("笔记过长，请通过分页工具读取。"));
    }

    void load()
      .then((value) => {
        if (!active) return;
        setRead(value);
        setDraft({
          path: value.path,
          summary: value.document?.summary ?? "",
          content: value.content,
        });
      })
      .catch(() => {
        if (active) {
          onShowToast?.(t("笔记无法读取，可能已更新或删除。请重新读取。"), "error");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId, scope, path, generation, revision, reload, onShowToast]);

  async function save(action: "write" | "delete") {
    if (busy) return;
    setBusy(true);
    try {
      await window.eidosRuntime.memory("memory/edit", {
        projectId: projectId ?? null,
        scope,
        operationId: crypto.randomUUID(),
        action,
        path: path ?? draft.path,
        expectedRevision: read?.revision ?? 0,
        ...(action === "write"
          ? {
              summary: draft.summary,
              content: draft.content,
              title: read?.document?.title ?? draft.path.replace(/\.md$/, ""),
              kind: read?.document?.kind ?? "feedback",
            }
          : {}),
      });
      if (!mounted.current) return;
      setEditing(false);
      setDeleting(false);
      setRevision(undefined);
      dirtyRef.current = false;
      onDirty(false);
      onSaved(action === "delete" ? "MEMORY.md" : path ?? draft.path);
      setReload((value) => value + 1);
    } catch (error) {
      if (mounted.current) {
        onShowToast?.(saveFailureMessage(error), "error");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const index = path === "MEMORY.md";
  const current = !read || read.revision === read.currentRevision;
  const subtitle = index
    ? t("模型先读取这份索引，再按需打开笔记。")
    : read?.document?.archived
      ? t("这份笔记已归档，后续对话不会自动使用。你可以恢复它或彻底删除。")
      : null;

  return (
    <section
      className={`memory-note ${editing ? "memory-note--editing" : ""}`}
      aria-label={t("记忆正文")}
      aria-busy={loading || busy}
    >
      <header className="memory-note-heading">
        <div className="memory-note-title-wrap">
          <div className="memory-note-tag-row">
            <h2>{path ?? t("新建笔记")}</h2>
            {index ? (
              <StatusBadge tone="neutral" className="memory-tag-badge">
                {t("系统索引")}
              </StatusBadge>
            ) : read?.revision != null && !editing ? (
              <span className="memory-revision-badge">
                v{read.revision}
                {current ? t("（最新）") : t("（历史）")}
              </span>
            ) : null}
          </div>
          {subtitle && <p>{subtitle}</p>}
        </div>

        {editing ? (
          <div className="memory-note-actions-header">
            {dirty && (
              <span className="memory-dirty-indicator">{t("尚未保存")}</span>
            )}
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                dirtyRef.current = false;
                setEditing(false);
                onDirty(false);
                if (path === null) onSelect("MEMORY.md");
                else setReload((value) => value + 1);
              }}
            >
              {t("取消编辑")}
            </Button>
            <Button
              type="button"
              size="small"
              variant="primary"
              disabled={
                busy ||
                !draft.content.trim() ||
                (path === null && !draft.path.endsWith(".md"))
              }
              onClick={() => void save("write")}
            >
              {busy ? t("正在保存…") : t("保存笔记")}
            </Button>
          </div>
        ) : read ? (
          <div className="memory-note-actions-header">
            {read.document && (
              <div className="memory-popover-anchor" ref={historyRef}>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={loading || busy}
                  aria-expanded={historyOpen}
                  aria-haspopup="dialog"
                  onClick={() => setHistoryOpen(!historyOpen)}
                >
                  {t("来源和版本")}
                </Button>

                {historyOpen && (
                  <div
                    className="memory-history-popover"
                    role="dialog"
                    aria-label={t("来源和版本")}
                  >
                    <div className="memory-popover-section">
                      <p className="memory-meta-updated">
                        {t("更新时间：{{value}}", { value: new Date(read.document.updatedAt).toLocaleString(uiLocale()) })}
                      </p>
                      <p className="memory-meta-updated">
                        {t("上次读取：{{value}}", { value: read.document.lastReadAt ? new Date(read.document.lastReadAt).toLocaleString(uiLocale()) : t("尚未读取") })}
                      </p>
                      <label className="memory-meta-version-select">
                        <span>{t("版本")}</span>
                        <div className="memory-select-wrapper">
                          <Select
                            aria-label={t("记忆版本")}
                            value={read.revision}
                            onChange={(event) => {
                              setRevision(Number(event.target.value));
                              setHistoryOpen(false);
                            }}
                          >
                            {(read.revisions ?? []).map((value) => (
                              <option key={value} value={value}>
                                v{value}
                                {value === read.currentRevision ? t("（当前）") : ""}
                              </option>
                            ))}
                          </Select>
                        </div>
                      </label>
                    </div>

                    <div className="memory-details-actions">
                      <div className="memory-evidence-group">
                        {(read.document.evidence ?? []).map((source) => (
                          <Button
                            key={source.itemId}
                            variant="secondary"
                            size="small"
                            disabled={!onOpenSource}
                            onClick={() => {
                              setHistoryOpen(false);
                              onOpenSource?.(source.sessionId);
                            }}
                          >
                            {source.evidenceClass === "observed_external" ? t("查看外部来源") : t("查看来源对话")}
                          </Button>
                        ))}
                      </div>

                      {current && (
                        <Button
                          variant="danger"
                          size="small"
                          onClick={() => {
                            setHistoryOpen(false);
                            setDeleting(true);
                          }}
                        >
                          {t("删除笔记")}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {!index && current && (
              <Button
                size="small"
                variant={read.document?.archived ? "primary" : "secondary"}
                disabled={loading || busy}
                onClick={() =>
                  read.document?.archived ? void save("write") : setEditing(true)
                }
              >
                {read.document?.archived ? (busy ? t("正在恢复…") : t("恢复笔记")) : t("编辑")}
              </Button>
            )}
          </div>
        ) : null}
      </header>

      {loading ? (
        <div className="memory-note-loading" role="status">
          <div className="memory-spinner" />
          <p>{t("正在读取笔记…")}</p>
        </div>
      ) : editing ? (
        <form
          className="memory-note-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save("write");
          }}
        >
          {path === null && (
            <label className="memory-form-item">
              <span className="memory-form-label">{t("文件名")}</span>
              <input
                aria-label={t("笔记文件名")}
                placeholder="feedback_testing.md"
                maxLength={200}
                value={draft.path}
                disabled={busy}
                onChange={(event) =>
                  setDraft({ ...draft, path: event.target.value })
                }
              />
            </label>
          )}

          <label className="memory-form-item">
            <span className="memory-form-label">{t("简短摘要")}</span>
            <input
              aria-label={t("笔记摘要")}
              placeholder={t("可选，留空时会自动补充摘要…")}
              maxLength={240}
              value={draft.summary}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, summary: event.target.value })
              }
            />
          </label>

          <div className="memory-form-item memory-form-item--grow">
            <MarkdownEditor
              title={t("Markdown 正文")}
              ariaLabel={t("笔记正文")}
              value={draft.content}
              placeholder={t("输入正文内容，支持标准 Markdown…")}
              maxLength={65536}
              disabled={busy}
              fillParent
              onChange={(content) =>
                setDraft((previous) => ({ ...previous, content }))
              }
            />
          </div>
        </form>
      ) : (
        <div className="memory-note-body">
          <MarkdownContent
            content={read?.content ?? ""}
            onNoteLink={onSelect}
          />
        </div>
      )}

      <ConfirmDialog
        open={deleting}
        title={t("删除这份记忆")}
        description={t("正文和历史版本将被删除，相关上下文将被撤销。原始聊天会保留。")}
        confirmLabel={t("删除笔记")}
        isDestructive
        busy={busy}
        onConfirm={() => void save("delete")}
        onCancel={() => setDeleting(false)}
      />
    </section>
  );
}

function saveFailureMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code.endsWith(":MEMORY_UNSAFE_TEXT")) {
    return t("笔记包含不可见的格式控制字符。你的编辑仍在此处，请删除这些字符后保存。");
  }
  if (code.endsWith(":MEMORY_SENSITIVE_CONTENT")) {
    return t("笔记包含疑似凭据。你的编辑仍在此处，请移除相关内容后保存。");
  }
  return t("保存失败，笔记可能已被其他任务修改。你的编辑仍在此处，请重新核对后保存。");
}
