import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Decoration, Diff, Hunk, getChangeKey, parseDiff } from "react-diff-view";
import type { Item } from "../contracts.js";
import { committedFileDiff, projectNetFileDiff } from "../persisted-file-diff.js";
import { userFacingError } from "../session-state.js";
import { useArtifacts } from "./ArtifactContext.js";
import { Button } from "./Button.js";
import { tokenizeDiffHunks } from "./diff-syntax.js";
import { ReviewFileHeader } from "./ReviewFileHeader.js";
import { ToastContainer } from "./ToastContainer.js";
import { Tooltip } from "./Tooltip.js";
import { ToolTextView } from "./ToolTextView.js";
import { t, getLanguage } from "../../../shared/i18n/index.js";

function cleanFilePath(file: { oldPath: string; newPath: string }): string {
  const raw = file.newPath && file.newPath !== "/dev/null" ? file.newPath : file.oldPath;
  return raw.replace(/^[ab]\//, "");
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

function ExpandIcon({ collapse }: { collapse: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      {collapse
        ? <path d="M5 3v5m-2-2 2 2 2-2M5 17v-5m-2 2 2-2 2 2M10 5h7M10 10h7M10 15h7" />
        : <path d="M5 8V3m-2 2 2-2 2 2M5 12v5m-2-2 2 2 2-2M10 5h7M10 10h7M10 15h7" />}
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M16.5 8a6.5 6.5 0 0 0-11.1-2L4 7.5M3.5 4.5v3h3M3.5 12a6.5 6.5 0 0 0 11.1 2L16 12.5M16.5 15.5v-3h-3" />
    </svg>
  );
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

export interface TextReviewPanelProps {
  sessionId: string;
  runId?: string | undefined;
  path?: string | undefined;
  items: Item[];
  loading?: boolean | undefined;
  error?: string | undefined;
  onFeedback?(text: string): Promise<void>;
  disabled?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
  expanded?: boolean | undefined;
}

export function TextReviewPanel({
  sessionId,
  runId,
  path,
  items,
  loading = false,
  error,
  onFeedback,
  disabled = false,
  onRefresh,
  expanded = false,
}: TextReviewPanelProps) {
  const actions = useArtifacts();
  const [scope, setScope] = useState<"turn" | "task">("turn");
  // 行内草稿与未提交共用同一交互：点 gutter 在该行下方展开。
  const [draft, setDraft] = useState<{
    filePath: string;
    toolCallId: string;
    changeKey: string;
    anchorText: string;
  }>();
  const [draftBody, setDraftBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedbackError, setFeedbackError] = useState("");
  const [openError, setOpenError] = useState("");

  const scopedItems = useMemo(() => {
    if (scope === "turn") {
      return items.filter((item) => item.runId === runId);
    }
    return items;
  }, [items, scope, runId]);

  const fileSummaries = useMemo<FileReviewSummary[]>(() => {
    const map = new Map<string, FileReviewSummary>();
    const sorted = [...scopedItems].sort((a, b) => a.createdAt - b.createdAt || a.ordinal - b.ordinal);

    for (const item of sorted) {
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
            const summary = map.get(missingPath) ?? {
              path: missingPath,
              additions: undefined,
              deletions: undefined,
              changes: [],
              openPath: missingPath,
            };
            summary.changes.push({ item, toolCallId: call.id });
            map.set(missingPath, summary);
          }
        }
        continue;
      }

      try {
        const parsed = parseDiff(call.changeDiff);
        for (const file of parsed) {
          const cleanPath = cleanFilePath(file) || fallbackItemPath(item);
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

    const result = [...map.values()].map((summary): FileReviewSummary => {
      const net = projectNetFileDiff(summary.changes.map((change) => committedFileDiff(change.item, change.parsedFile)));
      const last = summary.changes.at(-1);
      return {
        ...summary,
        additions: net?.additions,
        deletions: net?.deletions,
        changes: net && last ? [{ ...last, parsedFile: net.file }] : summary.changes,
      };
    });

    return result.sort((a, b) => a.path.localeCompare(b.path));
  }, [scopedItems, getLanguage()]);

  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of fileSummaries) {
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
    return { additions, deletions, known: fileSummaries.every((file) => file.additions !== undefined && file.deletions !== undefined) };
  }, [fileSummaries]);

  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => {
    return path ? new Set([path]) : new Set();
  });

  const autoExpandedKeyRef = useRef<string>("");

  useEffect(() => {
    if (path) {
      setExpandedKeys((prev) => new Set([...prev, path]));
    }
  }, [path]);

  useEffect(() => {
    if (path) return;
    const currentKey = `${scope}:${runId}:${fileSummaries.map((f) => f.path).join(",")}`;
    if (!fileSummaries.length) return;
    if (autoExpandedKeyRef.current !== currentKey) {
      autoExpandedKeyRef.current = currentKey;
      if (fileSummaries.length === 1 && fileSummaries[0]) {
        setExpandedKeys(new Set([fileSummaries[0].path]));
      }
    }
  }, [fileSummaries, path, scope, runId]);

  const allFilesExpanded = fileSummaries.length > 0
    && fileSummaries.every((f) => expandedKeys.has(f.path));

  const toggleAllExpanded = useCallback(() => {
    if (allFilesExpanded) {
      setExpandedKeys(new Set());
    } else {
      setExpandedKeys(new Set(fileSummaries.map((f) => f.path)));
    }
  }, [allFilesExpanded, fileSummaries]);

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

  const sendFeedback = async () => {
    if (!onFeedback || !draft || !draftBody.trim()) return;
    setBusy(true);
    setFeedbackError("");
    try {
      await onFeedback(t("请处理以下文本修改反馈。以下位置属于工具执行时的 Diff，请先核对当前文件。\n{{anchorText}}\n用户意见：{{draftBody}}", { anchorText: draft.anchorText, draftBody }));
      setDraftBody("");
      setDraft(undefined);
    } catch (cause) {
      setFeedbackError(userFacingError(cause));
    } finally {
      setBusy(false);
    }
  };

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
              onClick={() => void sendFeedback()}
            >
              {t("发送反馈")}
            </Button>
            <Button
              variant="ghost"
              size="small"
              onClick={() => { setDraft(undefined); setDraftBody(""); setFeedbackError(""); }}
            >
              {t("取消")}
            </Button>
          </div>
          {feedbackError && <p className="text-review-error" role="alert">{feedbackError}</p>}
        </div>
      ),
    };
  }

  return (
    <section
      className={`git-changes-panel text-review-panel${expanded ? " git-changes-panel--expanded text-review-panel--expanded" : ""}`}
      aria-label={t("文本修改审查")}
    >
      <header className="git-changes-toolbar" aria-label={t("审查工具栏")}>
        <div className="git-changes-toolbar-left">
          <div className="git-scope-tabs" role="tablist" aria-label={t("审查范围")}>
            <button
              type="button"
              role="tab"
              className="git-scope-tab"
              aria-selected={scope === "turn"}
              onClick={() => setScope("turn")}
            >
              {t("最近一轮")}
            </button>
            <button
              type="button"
              role="tab"
              className="git-scope-tab"
              aria-selected={scope === "task"}
              onClick={() => setScope("task")}
            >
              {t("整个任务")}
            </button>
          </div>

          <span className="sr-only">
            {t("共 {{count}} 个文件修改", { count: fileSummaries.length })}
          </span>

          <div className="git-review-stats" aria-label={t("变更统计")}>
            {totalStats.known ? <>
              <span className="git-review-stat git-review-stat--addition">+{totalStats.additions}</span>
              <span className="git-review-stat git-review-stat--deletion">-{totalStats.deletions}</span>
            </> : <span>{t("行数未完整统计")}</span>}
          </div>
        </div>

        <div className="git-changes-toolbar-right">
          <Tooltip content={allFilesExpanded ? t("折叠全部差异") : t("展开全部差异")}>
            <Button
              variant="ghost"
              size="small"
              className="git-icon-button"
              icon={<ExpandIcon collapse={allFilesExpanded} />}
              aria-label={allFilesExpanded ? t("折叠全部差异") : t("展开全部差异")}
              title={allFilesExpanded ? t("折叠全部差异") : t("展开全部差异")}
              disabled={fileSummaries.length === 0}
              onClick={toggleAllExpanded}
            >
              <span className="sr-only">{allFilesExpanded ? t("折叠全部差异") : t("展开全部差异")}</span>
            </Button>
          </Tooltip>
          <Tooltip content={t("刷新修改记录")}>
            <Button
              variant="ghost"
              size="small"
              className="git-icon-button"
              icon={<RefreshIcon />}
              loading={loading}
              aria-label={t("刷新修改记录")}
              title={t("刷新修改记录")}
              onClick={onRefresh}
            >
              <span className="sr-only">{t("刷新修改记录")}</span>
            </Button>
          </Tooltip>
        </div>
      </header>

      {(openError || error) && (
        <ToastContainer
          toasts={[{
            id: `text-review-error-${openError || error}`,
            message: openError || t("修改记录尚未完整读取：{{error}}", { error }),
            type: "error",
            duration: 4000,
          }]}
          onDismiss={() => setOpenError("")}
        />
      )}

      <div className="git-review-files">
        {loading && fileSummaries.length === 0 && (
          <p className="text-review-status" role="status">{t("正在读取更早的修改记录…")}</p>
        )}

        {fileSummaries.length === 0 && !loading && !error && (
          <div className="git-review-empty">
            <strong>{scope === "turn" ? t("本轮还没有已记录的文件补丁。") : t("整个任务尚无可展示的文本补丁。")}</strong>
            <span>{t("当智能体编辑工作区文件时，修改差异将显示在此处。")}</span>
          </div>
        )}

        {fileSummaries.length > 0 && (
          <section className="git-file-group" aria-label={t("修改")}>
            <h2>{t("修改")} <span>{fileSummaries.length}</span></h2>
            {fileSummaries.map((file) => {
              const isFileExpanded = expandedKeys.has(file.path);
              const openPath = file.openPath;
              return (
                <article
                  className={`git-review-file${isFileExpanded ? " git-review-file--expanded" : ""}`}
                  key={file.path}
                >
                  <ReviewFileHeader
                    path={file.path}
                    expanded={isFileExpanded}
                    controlsId={`text-review-diff-${encodeURIComponent(file.path)}`}
                    onToggle={() => toggleFile(file.path)}
                    additions={file.additions}
                    deletions={file.deletions}
                    statsUnknownLabel={t("行数未完整统计")}
                    showEditorAction={Boolean(openPath)}
                    onOpenInEditor={() => {
                      if (!openPath) return;
                      setOpenError("");
                      const request = actions?.openExternal
                        ? Promise.resolve(actions.openExternal(openPath))
                        : window.eidosRuntime.openWorkspacePathInEditor(sessionId, openPath);
                      void request.catch((cause: unknown) => {
                        setOpenError(userFacingError(cause));
                      });
                    }}
                    showWorkspaceAction={Boolean(openPath)}
                    workspaceDisabled={!actions?.openFile}
                    onOpenInWorkspace={() => {
                      if (!openPath || !actions?.openFile) return;
                      actions.openFile(openPath);
                    }}
                  />

                  {isFileExpanded && (
                    <div
                      id={`text-review-diff-${encodeURIComponent(file.path)}`}
                      className="git-file-diff-scroll"
                    >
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
                              tokens={tokenizeDiffHunks(change.parsedFile.hunks, file.path)}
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
                                    anchorText: t("Run: {{runId}}\nToolCall: {{id}}\n文件: {{path}}\n位置: {{side}} 第 {{line}} 行\nBase SHA: {{baseSha256}}", { runId: change.item.runId, id: call.id, path: file.path, side: side ?? "new", line, baseSha256: call.baseSha256 ?? t("无") }),
                                  });
                                  setDraftBody("");
                                  setFeedbackError("");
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
      </div>
    </section>
  );
}
