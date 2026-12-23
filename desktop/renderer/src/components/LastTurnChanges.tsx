import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Decoration, Diff, Hunk, getChangeKey, parseDiff } from "react-diff-view";
import type { Item } from "../contracts.js";
import { joinWorkspacePath } from "../platform.js";
import { committedFileDiff, projectNetFileDiff } from "../persisted-file-diff.js";
import { useArtifacts } from "./ArtifactContext.js";
import { userFacingError } from "../session-state.js";
import { ToolTextView } from "./ToolTextView.js";
import { Button } from "./Button.js";
import { ContextMenu } from "./DropdownMenu.js";
import { useInputContext } from "./InputContext.js";
import { tokenizeDiffHunks } from "./diff-syntax.js";
import { ReviewFileHeader } from "./ReviewFileHeader.js";
import { buildReviewFileMenuItems } from "./review-file-menu.js";
import { t, getLanguage } from "../../../shared/i18n/index.js";

function cleanFilePath(file: { oldPath: string; newPath: string }): string {
  const raw = file.newPath && file.newPath !== "/dev/null" ? file.newPath : file.oldPath;
  return raw.replace(/^[ab]\//, "");
}

function cleanFocusPath(focus?: string): string | undefined {
  if (!focus) return undefined;
  return focus.replace(/^[ab]\//, "");
}

function fallbackItemPath(item: Item): string | undefined {
  const raw = item.toolCall?.resultJson;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const data = (parsed as Record<string, unknown>).data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
    const rec = data as Record<string, unknown>;
    const path = rec.path;
    if (typeof path === "string" && path && !path.includes("\0")) return path.replace(/^\.\//, "");
    const changes = rec.changes;
    if (Array.isArray(changes)) {
      for (const value of changes) {
        if (!value || typeof value !== "object") continue;
        const record = value as Record<string, unknown>;
        const candidate = record.newPath ?? record.path;
        if (typeof candidate === "string" && candidate && !candidate.includes("\0")) {
          return candidate.replace(/^\.\//, "");
        }
      }
    }
    for (const key of ["created", "modified", "deleted"]) {
      const list = rec[key];
      if (Array.isArray(list)) {
        const first = list.find((entry): entry is string => typeof entry === "string" && Boolean(entry));
        if (first) return first.replace(/^\.\//, "");
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface ItemReviewStats {
  additions: number;
  deletions: number;
  count: number;
  allExpanded: boolean;
  statsKnown: boolean;
}

interface FileChangeEntry {
  item: Item;
  toolCallId: string;
  parsedFile?: ReturnType<typeof parseDiff>[number];
  rawDiff?: string;
  hash?: string;
  bytes?: number;
}

interface FileReviewSummary {
  path: string;
  additions: number | undefined;
  deletions: number | undefined;
  changes: FileChangeEntry[];
  openPath?: string;
}

export function LastTurnChanges({ sessionId, previousItemId, items, runId, focusPath, onFeedback, disabled, entireTask = false, expanded = false, workspaceRoot, onStats, expandSignal }: {
  entireTask?: boolean;
  expanded?: boolean | undefined;
  workspaceRoot?: string | undefined;
  sessionId: string;
  previousItemId?: string | undefined;
  items: Item[];
  runId?: string | undefined;
  focusPath?: string | undefined;
  onFeedback?: ((text: string) => Promise<void>) | undefined;
  disabled: boolean;
  onStats?: ((stats: ItemReviewStats) => void) | undefined;
  expandSignal?: { id: number; expand: boolean } | undefined;
}) {
  const actions = useArtifacts();
  const inputContext = useInputContext();
  const [older, setOlder] = useState<Item[]>([]);
  const [cursor, setCursor] = useState(previousItemId);
  const [loading, setLoading] = useState(false);
  const currentItems = useMemo(() => [...new Map([...older, ...items].map((item) => [item.id, item])).values()]
    .filter((item) => entireTask || item.runId === runId)
    .sort((a, b) => a.createdAt - b.createdAt || a.ordinal - b.ordinal),
  [older, items, entireTask, runId]);

  const fileSummaries = useMemo<FileReviewSummary[]>(() => {
    const map = new Map<string, FileReviewSummary>();
    for (const item of currentItems) {
      const call = item.toolCall;
      if (!call) continue;
      if (call.changeDiffHash) {
        const fallbackPath = fallbackItemPath(item);
        const pathKey = fallbackPath ?? `patch-${call.id}`;
        const existing = map.get(pathKey) ?? {
          path: fallbackPath ?? t("补丁 {{id}}", { id: call.id.slice(0, 8) }),
          additions: 0,
          deletions: 0,
          changes: [],
          ...(fallbackPath ? { openPath: fallbackPath } : {}),
        };
        if (fallbackPath && !existing.openPath) existing.openPath = fallbackPath;
        existing.changes.push({
          item,
          toolCallId: call.id,
          hash: call.changeDiffHash,
          bytes: call.changeDiffBytes ?? 0,
        });
        map.set(pathKey, existing);
        continue;
      }
      if (!call.changeDiff) {
        if (item.kind === "file_change" || ["apply_patch", "write_file", "delete_file"].includes(call.toolName)) {
          const missingPath = fallbackItemPath(item);
          if (missingPath) {
            const summary = map.get(missingPath) ?? { path: missingPath, additions: undefined, deletions: undefined, changes: [], openPath: missingPath };
            summary.changes.push({ item, toolCallId: call.id });
            map.set(missingPath, summary);
          }
        }
        continue;
      }
      const fallbackPath = fallbackItemPath(item);
      try {
        const parsed = parseDiff(call.changeDiff);
        for (const file of parsed) {
          const cleanPath = cleanFilePath(file) || fallbackPath;
          if (!cleanPath) continue;
          if (file.oldPath !== cleanPath && !map.has(cleanPath) && map.has(file.oldPath)) {
            const previous = map.get(file.oldPath)!;
            map.delete(file.oldPath);
            previous.path = cleanPath;
            previous.openPath = cleanPath;
            map.set(cleanPath, previous);
          }
          const existing = map.get(cleanPath) ?? {
            path: cleanPath,
            additions: 0,
            deletions: 0,
            changes: [],
            openPath: cleanPath,
          };
          existing.changes.push({
            item,
            toolCallId: call.id,
            parsedFile: file,
          });
          map.set(cleanPath, existing);
        }
      } catch {
        const pathKey = `raw-${call.id}`;
        const existing = map.get(pathKey) ?? {
          path: t("未格式化变更 ({{id}})", { id: call.id.slice(0, 8) }),
          additions: 0,
          deletions: 0,
          changes: [],
        };
        existing.changes.push({
          item,
          toolCallId: call.id,
          rawDiff: call.changeDiff,
        });
        map.set(pathKey, existing);
      }
    }
    return [...map.values()].filter((summary) => !focusPath || !summary.openPath || summary.path === cleanFocusPath(focusPath))
      .map((summary): FileReviewSummary => {
        const net = projectNetFileDiff(summary.changes.map((change) => committedFileDiff(change.item, change.parsedFile)));
        const last = summary.changes.at(-1);
        return { ...summary, additions: net?.additions, deletions: net?.deletions,
          changes: net && last ? [{ ...last, parsedFile: net.file }] : summary.changes };
      }).sort((a, b) => a.path.localeCompare(b.path));
  }, [currentItems, focusPath, getLanguage()]);

  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of fileSummaries) {
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
    return { additions, deletions, known: fileSummaries.every((file) => file.additions !== undefined && file.deletions !== undefined) };
  }, [fileSummaries]);

  const focused = cleanFocusPath(focusPath);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => (
    focused ? new Set([focused]) : new Set()
  ));

  const autoExpandedKeyRef = useRef<string>("");

  useEffect(() => {
    if (focused) {
      setExpandedKeys((prev) => new Set([...prev, focused]));
    }
  }, [focused]);

  useEffect(() => {
    if (focused) return;
    const currentKey = `${entireTask}:${runId}:${fileSummaries.map((f) => f.path).join(",")}`;
    if (!fileSummaries.length) return;
    if (autoExpandedKeyRef.current !== currentKey) {
      autoExpandedKeyRef.current = currentKey;
      if (fileSummaries.length === 1 && fileSummaries[0]) {
        setExpandedKeys(new Set([fileSummaries[0].path]));
      }
    }
  }, [fileSummaries, focused, entireTask, runId]);

  const allFilesExpanded = fileSummaries.length > 0
    && fileSummaries.every((f) => expandedKeys.has(f.path));

  useEffect(() => {
    onStats?.({
      additions: totalStats.additions,
      deletions: totalStats.deletions,
      count: fileSummaries.length,
      allExpanded: allFilesExpanded,
      statsKnown: totalStats.known,
    });
  }, [onStats, totalStats.additions, totalStats.deletions, totalStats.known, fileSummaries.length, allFilesExpanded]);

  useEffect(() => {
    if (!expandSignal) return;
    if (expandSignal.expand) {
      setExpandedKeys(new Set(fileSummaries.map((f) => f.path)));
    } else {
      setExpandedKeys(new Set());
    }
    // fileSummaries 变化时沿用最近一次展开意图，保持工具栏与列表一致。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandSignal]);

  const toggleFile = useCallback((filePath: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  }, []);

  const changesCount = currentItems.filter((item) => item.toolCall?.changeDiff || item.toolCall?.changeDiffHash).length;
  const hasFocusedChange = !focusPath || fileSummaries.some((f) => f.openPath !== undefined)
    || changesCount > 0 && currentItems.some((item) => item.toolCall?.changeDiffHash);
  // 行内草稿与未提交共用同一交互：点 gutter 在该行下方展开，其余位置不变。
  const [draft, setDraft] = useState<{
    filePath: string;
    toolCallId: string;
    changeKey: string;
    anchorText: string;
  }>();
  const [draftBody, setDraftBody] = useState("");
  const [sendError, setSendError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fileContextMenu, setFileContextMenu] = useState<{
    file: FileReviewSummary;
    x: number;
    y: number;
    element: HTMLElement;
  }>();

  useEffect(() => {
    setFileContextMenu(undefined);
  }, [sessionId, runId, entireTask]);

  const effectiveRoot = workspaceRoot ?? actions?.executionRoot;

  const openFileInEditor = (targetPath: string): void => {
    setError("");
    const request = actions?.openExternal
      ? Promise.resolve(actions.openExternal(targetPath))
      : window.eidosRuntime.openWorkspacePathInEditor(sessionId, targetPath);
    void request.catch((cause: unknown) => {
      setError(userFacingError(cause));
    });
  };

  const copyClipboard = async (text: string, toastMessage: string): Promise<void> => {
    if (!navigator?.clipboard?.writeText) {
      setError(t("当前环境不支持剪贴板复制。"));
      return;
    }
    setError("");
    try {
      await navigator.clipboard.writeText(text);
      actions?.showToast?.(toastMessage, "info", 2200);
    } catch (cause: unknown) {
      setError(userFacingError(cause));
    }
  };

  const extractSummaryDiff = (file: FileReviewSummary): string | undefined => {
    const chunks = file.changes
      .map((change) => change.item.toolCall?.changeDiff ?? change.rawDiff)
      .filter((chunk): chunk is string => Boolean(chunk && chunk.trim()));
    return chunks.length > 0 ? chunks.join("\n") : undefined;
  };

  async function loadOlder() {
    if (!cursor) return;
    setLoading(true); setError("");
    try {
      const page = await window.eidosRuntime.readSession(sessionId, { beforeItemId: cursor, itemLimit: 200 });
      setOlder((current) => [...page.items, ...current]);
      if (entireTask) {
        setCursor(page.previousItemId);
      } else {
        setCursor(page.items.some((item) => item.runId !== runId) ? undefined : page.previousItemId);
      }
    } catch (cause) { setError(userFacingError(cause)); }
    finally { setLoading(false); }
  }

  async function send() {
    if (!onFeedback || !draft) return;
    setBusy(true); setSendError("");
    try {
      await onFeedback(t("请处理以下文本修改反馈。以下位置属于工具执行时的 Diff，请先核对当前文件。\n{{anchorText}}\n用户意见：{{draftBody}}", { anchorText: draft.anchorText, draftBody }));
      setDraftBody("");
      setDraft(undefined);
    } catch (cause) { setSendError(userFacingError(cause)); }
    finally { setBusy(false); }
  }

  function draftWidgets(filePath: string, toolCallId: string): Record<string, ReactNode> {
    if (!draft || draft.filePath !== filePath || draft.toolCallId !== toolCallId) return {};
    return {
      [draft.changeKey]: (
        <div className="review-comment-draft">
          <textarea
            aria-label={t("本轮修改反馈")}
            value={draftBody}
            onChange={(event) => setDraftBody(event.target.value)}
            placeholder={t("输入针对选中代码行的修改意见...")}
            maxLength={8192}
          />
          <div>
            <Button
              variant="secondary"
              size="small"
              disabled={disabled || busy || !draftBody.trim()}
              loading={busy}
              onClick={() => void send()}
            >
              {t("发送反馈")}
            </Button>
            <Button
              variant="ghost"
              size="small"
              onClick={() => { setDraft(undefined); setDraftBody(""); setSendError(""); }}
            >
              {t("取消")}
            </Button>
          </div>
          {sendError && <p className="text-review-error" role="alert">{sendError}</p>}
        </div>
      ),
    };
  }

  return (
    <section className="last-turn-changes" aria-label={entireTask ? t("整个任务修改记录") : t("最近一轮修改")}>
      {cursor && (
        <div className="text-review-load-older">
          <Button variant="secondary" size="small" disabled={loading} onClick={() => void loadOlder()}>
            {t("加载更早的修改记录")}
          </Button>
        </div>
      )}
      {error && <p className="text-review-error" role="alert">{error}</p>}
      <div className="git-review-files">
        {fileSummaries.length > 0 && (
          <section className="git-file-group" aria-label={t("修改")}>
            <h2>{t("修改")} <span>{fileSummaries.length}</span></h2>
            {fileSummaries.map((file) => {
          const isFileExpanded = expandedKeys.has(file.path);
          return (
            <article
              className={`git-review-file${isFileExpanded ? " git-review-file--expanded" : ""}`}
              key={file.path}
            >
              <ReviewFileHeader
                path={file.path}
                expanded={isFileExpanded}
                controlsId={`last-turn-diff-${encodeURIComponent(file.path)}`}
                onToggle={() => toggleFile(file.path)}
                additions={file.additions}
                deletions={file.deletions}
                statsUnknownLabel={t("行数未完整统计")}
                contextMenuActive={fileContextMenu?.file.path === file.path}
                onContextMenu={file.openPath ? (event) => {
                  event.preventDefault();
                  const fallbackFocus = event.currentTarget.querySelector<HTMLElement>(".git-file-button")
                    ?? event.currentTarget;
                  setFileContextMenu({
                    file,
                    x: event.clientX,
                    y: event.clientY,
                    element: fallbackFocus,
                  });
                } : undefined}
                showMoreAction={Boolean(file.openPath)}
                onMoreAction={file.openPath ? (event) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setFileContextMenu({
                    file,
                    x: rect.right,
                    y: rect.bottom + 4,
                    element: event.currentTarget,
                  });
                } : undefined}
                showEditorAction={Boolean(file.openPath)}
                onOpenInEditor={() => {
                  if (!file.openPath) return;
                  openFileInEditor(file.openPath);
                }}
                showWorkspaceAction={Boolean(file.openPath)}
                workspaceDisabled={!actions?.openFile}
                onOpenInWorkspace={() => {
                  if (!file.openPath || !actions?.openFile) return;
                  actions.openFile(file.openPath);
                }}
              />

              {isFileExpanded && (
                <div
                  id={`last-turn-diff-${encodeURIComponent(file.path)}`}
                  className="git-file-diff-scroll"
                >
                  {focusPath && !file.openPath && (
                    <p className="text-review-note">{t("完整补丁包含此次工具调用的全部文件。")}</p>
                  )}
                  {file.changes.map((change, idx) => {
                    if (change.hash) {
                      return (
                        <ToolTextView
                          key={change.hash}
                          sessionId={sessionId}
                          toolCallId={change.toolCallId}
                          field="diff"
                          sha256={change.hash}
                          totalBytes={change.bytes!}
                        />
                      );
                    }
                    if (change.parsedFile) {
                      return (
                        <Diff
                          key={`${change.item.id}:${idx}`}
                          className={expanded ? "git-diff-unified git-diff-unified--dual" : "git-diff-unified"}
                          viewType="unified"
                          diffType={change.parsedFile.type}
                          hunks={change.parsedFile.hunks}
                          tokens={tokenizeDiffHunks(change.parsedFile.hunks, file.openPath ?? file.path)}
                          gutterClassName="git-diff-line-numbers"
                          renderGutter={({ change: lineChange, side, renderDefault }) => {
                            if (expanded) return renderDefault();
                            if (side === "new") return null;
                            return lineChange.type === "insert" ? lineChange.lineNumber : renderDefault();
                          }}
                          gutterEvents={{
                            onClick: ({ change: lineChange, side }) => {
                              if (!lineChange) return;
                              const line = lineChange.type === "normal"
                                ? (side === "old" ? lineChange.oldLineNumber : lineChange.newLineNumber)
                                : lineChange.lineNumber;
                              const call = change.item.toolCall!;
                              setDraft({
                                filePath: file.path,
                                toolCallId: change.toolCallId,
                                changeKey: getChangeKey(lineChange),
                                anchorText: t("Run: {{runId}}\nToolCall: {{id}}\n文件: {{openPath}}\n位置: {{side}} 第 {{line}} 行\nBase SHA: {{baseSha256}}", { runId: change.item.runId, id: call.id, openPath: file.openPath ?? file.path, side: side ?? "new", line, baseSha256: call.baseSha256 ?? t("无") }),
                              });
                              setDraftBody("");
                              setSendError("");
                            },
                          }}
                          widgets={draftWidgets(file.path, change.toolCallId)}
                        >
                          {(hunks) => hunks.flatMap((hunk) => [
                            <Decoration key={`dec:${hunk.content}`}>
                              <div className="git-hunk-decoration">
                                <code>{hunk.content}</code>
                              </div>
                            </Decoration>,
                            <Hunk key={`hunk:${hunk.content}`} hunk={hunk} />,
                          ])}
                        </Diff>
                      );
                    }
                    if (change.rawDiff) {
                      return (
                        <pre key={change.item.id} className="text-review-raw-diff">
                          {change.rawDiff}
                        </pre>
                      );
                    }
                    return null;
                  })}
                </div>
              )}
            </article>
          );
        })}
          </section>
        )}
        {!fileSummaries.length && (
          <div className="text-review-empty">
            <p>{entireTask ? t("整个任务尚无可展示的文本补丁。") : t("本轮还没有已记录的文件补丁。")}</p>
          </div>
        )}
        {focusPath && fileSummaries.length > 0 && !hasFocusedChange && (
          <div className="text-review-empty">
            <p>{t("未找到该文件的历史 Diff。")}</p>
          </div>
        )}
      </div>

      {fileContextMenu && fileContextMenu.file.openPath && (() => {
        const targetPath = fileContextMenu.file.openPath;
        const absolutePath = effectiveRoot ? joinWorkspacePath(effectiveRoot, targetPath) : targetPath;
        const diffText = extractSummaryDiff(fileContextMenu.file);
        return (
          <ContextMenu
            x={fileContextMenu.x}
            y={fileContextMenu.y}
            label={t("文件审查操作：{{targetPath}}", { targetPath })}
            restoreFocusElement={fileContextMenu.element}
            onClose={() => setFileContextMenu(undefined)}
            items={buildReviewFileMenuItems({
              onOpenInWorkspace: () => actions?.openFile?.(targetPath),
              openWorkspaceDisabled: !actions?.openFile,
              onOpenInEditor: () => openFileInEditor(targetPath),
              onShowInFinder: actions?.showInFinder
                ? () => {
                    setError("");
                    void Promise.resolve(actions.showInFinder!(absolutePath)).catch((cause: unknown) => {
                      setError(userFacingError(cause));
                    });
                  }
                : undefined,
              onQuoteToChat: inputContext
                ? () => {
                    void inputContext.add({ kind: "file", source: absolutePath });
                  }
                : undefined,
              onCopyRelativePath: () => void copyClipboard(targetPath, t("已复制相对路径")),
              onCopyAbsolutePath: () => void copyClipboard(absolutePath, t("已复制绝对路径")),
              onCopyDiff: diffText ? () => void copyClipboard(diffText, t("已复制 Diff")) : undefined,
            })}
          />
        );
      })()}
    </section>
  );
}
