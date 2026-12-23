import { pathBasename, revealFileLabel } from "../platform.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseDiff } from "react-diff-view";
import type { DeclaredOutputSummary, Item, Run } from "../contracts.js";
import { committedFileDiff, projectNetFileDiff, type ParsedFileDiff } from "../persisted-file-diff.js";
import { displayFilePath, useArtifacts, usePreviewUrl } from "./ArtifactContext.js";
import { Button } from "./Button.js";
import { DropdownMenu, type DropdownMenuItem } from "./DropdownMenu.js";
import { PreviewIcon, ExternalLinkIcon, FinderIcon, ChevronDownIcon } from "./MenuIcons.js";
import { ImageLightbox } from "./ImageLightbox.js";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon.js";
import { Tooltip } from "./Tooltip.js";
import { t } from "../../../shared/i18n/index.js";

type ChangeState = "committed" | "partial" | "planned";
type ArtifactKind = "document" | "pdf" | "presentation" | "spreadsheet" | "image" | "html" | "file";

export interface TurnTextChange {
  path: string;
  additions: number | undefined;
  deletions: number | undefined;
  state: ChangeState;
  deleted: boolean;
  runId: string;
  itemId: string;
  baseSha256?: string;
}

export interface TurnArtifact {
  path: string;
  kind: ArtifactKind;
  runId: string;
  itemId: string;
  executionRoot: string;
  version: string;
  sizeBytes: number;
  title?: string;
}

export interface TurnResultProjection {
  runId: string;
  textChanges: TurnTextChange[];
  artifacts: TurnArtifact[];
  additions?: number;
  deletions?: number;
  statsKnown: boolean;
}

interface ParsedFileChange {
  path: string;
  file?: ParsedFileDiff;
  deleted: boolean;
}

// Format chooses presentation, never whether a file is a deliverable.
const ARTIFACT_FORMATS: Record<string, ArtifactKind> = {
  doc: "document",
  docx: "document",
  pdf: "pdf",
  ppt: "presentation",
  pptx: "presentation",
  csv: "spreadsheet",
  tsv: "spreadsheet",
  xls: "spreadsheet",
  xlsx: "spreadsheet",
  xlsm: "spreadsheet",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  svg: "image",
  html: "html",
  htm: "html",
};

function parseObject(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function objectField(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? Reflect.get(value, key) : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry)) : [];
}

function fileName(path: string): string {
  return pathBasename(path) || path;
}

function fileExtension(path: string): string {
  const name = fileName(path);
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
}

function artifactKind(path: string): ArtifactKind | undefined {
  return ARTIFACT_FORMATS[fileExtension(path)];
}

function isOfficeArtifact(path: string): boolean {
  const kind = artifactKind(path);
  return kind === "document" || kind === "presentation"
    || (kind === "spreadsheet" && !["csv", "tsv"].includes(fileExtension(path)));
}

function normalizedPath(path: string): string {
  return path.replace(/^\.\//, "");
}

function parsedDiffChanges(diff: string): ParsedFileChange[] {
  try {
    return parseDiff(diff).flatMap((file) => {
      const path = normalizedPath(file.newPath === "/dev/null" ? file.oldPath : file.newPath);
      if (!path || path === "/dev/null") return [];
      return [{ path, file, deleted: file.type === "delete" }];
    });
  } catch {
    return [];
  }
}

function recordedTextChanges(item: Item): ParsedFileChange[] {
  const changes = new Map(parsedDiffChanges(item.toolCall?.changeDiff ?? "").map((change) => [change.path, change]));
  const toolName = item.toolCall?.toolName ?? "";
  if (["run_shell", "write_stdin", "control_shell", "shell"].includes(toolName)) return [...changes.values()];
  const result = parseObject(item.toolCall?.resultJson);
  const data = objectField(result, "data");
  const addRecordedPath = (value: unknown, deleted: boolean): void => {
    if (typeof value !== "string") return;
    const path = normalizedPath(value);
    if (!path || path === "/dev/null") return;
    const kind = artifactKind(path);
    if (!deleted && (kind === "pdf" || kind === "image" || isOfficeArtifact(path))) return;
    const current = changes.get(path);
    if (current) {
      if (deleted) current.deleted = true;
      return;
    }
    changes.set(path, { path, deleted });
  };
  for (const key of ["created", "modified"]) {
    for (const path of stringArray(objectField(data, key))) addRecordedPath(path, false);
  }
  for (const path of stringArray(objectField(data, "deleted"))) addRecordedPath(path, true);
  const resultChanges = objectField(data, "changes");
  if (Array.isArray(resultChanges)) {
    for (const value of resultChanges) {
      if (!value || typeof value !== "object") continue;
      const path = typeof Reflect.get(value, "newPath") === "string"
        ? Reflect.get(value, "newPath")
        : Reflect.get(value, "path");
      const kind = Reflect.get(value, "kind");
      addRecordedPath(path, kind === "delete");
    }
  }
  return [...changes.values()];
}

function changeState(item: Item): ChangeState {
  const result = parseObject(item.toolCall?.resultJson);
  if (item.status === "in_progress" || item.toolCall?.status === "running" || item.toolCall?.approvalStatus === "pending") {
    return "planned";
  }
  if (
    item.status === "completed"
    && item.toolCall?.status === "completed"
    && result.outcome !== "error"
    && result.reconciliationRequired !== true
  ) {
    return "committed";
  }
  return "partial";
}

function itemDeclaredOutputs(item: Item): TurnArtifact[] {
  const call = item.toolCall;
  if (call?.toolName !== "declare_outputs"
    || call.provenance?.kind !== "builtin"
    || call.provenance.sourceId !== "eidos.declare-outputs"
    || item.status !== "completed" || call.status !== "completed") return [];
  const result = parseObject(call.resultJson);
  if (result.outcome !== "success" || result.code !== "ok" || result.reconciliationRequired === true) return [];
  const data = objectField(result, "data");
  const executionRoot = objectField(data, "executionRoot");
  const outputs = objectField(data, "outputs");
  if (typeof executionRoot !== "string" || !(executionRoot.startsWith("/") || /^[A-Za-z]:[\\/]/.test(executionRoot))
    || !Array.isArray(outputs) || !outputs.length || outputs.length > 20) return [];
  const artifacts: TurnArtifact[] = [];
  for (const output of outputs) {
    const path = objectField(output, "path");
    const version = objectField(output, "version");
    const sizeBytes = objectField(output, "sizeBytes");
    const title = objectField(output, "title");
    if (typeof path !== "string" || !path || /[\x00-\x1f\x7f\\]/.test(path)
      || path.split("/").some((part) => !part || part === "." || part === "..")
      || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)
      || typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0
      || (title !== undefined && (typeof title !== "string" || !title.trim() || Array.from(title).length > 120))) return [];
    artifacts.push({
      path, kind: artifactKind(path) ?? "file", executionRoot, version, sizeBytes,
      runId: item.runId, itemId: item.id,
      ...(typeof title === "string" ? { title } : {}),
    });
  }
  return artifacts;
}

function artifactKey(artifact: TurnArtifact): string {
  return JSON.stringify([artifact.executionRoot, artifact.path]);
}

export function projectTurnResults(items: Item[], runId: string): TurnResultProjection {
  const changes = new Map<string, TurnTextChange>();
  const patches = new Map<string, Array<ParsedFileDiff | undefined>>();
  const artifacts = new Map<string, TurnArtifact>();

  for (const item of items.filter((candidate) => candidate.runId === runId).sort((a, b) => a.ordinal - b.ordinal)) {
    const call = item.toolCall;
    if (!call) continue;
    const state = changeState(item);
    for (const change of recordedTextChanges(item)) {
      const previousPath = change.file?.oldPath;
      if (previousPath && previousPath !== change.path && !changes.has(change.path) && changes.has(previousPath)) {
        changes.set(change.path, changes.get(previousPath)!);
        patches.set(change.path, patches.get(previousPath)!);
        changes.delete(previousPath);
        patches.delete(previousPath);
      }
      const chain = patches.get(change.path) ?? [];
      chain.push(committedFileDiff(item, change.file));
      patches.set(change.path, chain);
      const current = changes.get(change.path);
      if (!current) {
        changes.set(change.path, {
          path: change.path,
          additions: undefined,
          deletions: undefined,
          state,
          deleted: change.deleted,
          runId,
          itemId: item.id,
          ...(call.baseSha256 ? { baseSha256: call.baseSha256 } : {}),
        });
      } else {
        changes.set(change.path, {
          ...current,
          path: change.path,
          state: current.state === "partial" || state === "partial" ? "partial" : state,
          deleted: change.deleted,
          itemId: item.id,
          ...(call.baseSha256 ? { baseSha256: call.baseSha256 } : {}),
        });
      }
    }
    for (const artifact of itemDeclaredOutputs(item)) {
      artifacts.set(artifactKey(artifact), artifact);
    }
  }

  for (const [path, change] of changes) {
    const net = projectNetFileDiff(patches.get(path) ?? []);
    change.additions = net?.additions;
    change.deletions = net?.deletions;
  }
  const textChanges = [...changes.values()].sort((a, b) => a.path.localeCompare(b.path));
  const statsKnown = textChanges.every((change) => change.additions !== undefined && change.deletions !== undefined);
  return {
    runId,
    textChanges,
    artifacts: [...artifacts.values()].sort((a, b) => a.path.localeCompare(b.path)),
    ...(statsKnown ? {
      additions: textChanges.reduce((total, change) => total + (change.additions ?? 0), 0),
      deletions: textChanges.reduce((total, change) => total + (change.deletions ?? 0), 0),
    } : {}),
    statsKnown,
  };
}

const EMPTY_RUNS: Run[] = [];

export function collectOutputArtifacts(items: Item[]): TurnArtifact[] {
  const latest = new Map<string, TurnArtifact>();
  for (const item of items) {
    for (const artifact of itemDeclaredOutputs(item)) {
      latest.set(artifactKey(artifact), artifact);
    }
  }
  return [...latest.values()];
}

export function mergeOutputArtifacts(
  declaredOutputs: readonly DeclaredOutputSummary[] | undefined,
  items: Item[],
): TurnArtifact[] {
  const latest = new Map<string, TurnArtifact>();
  for (const summary of declaredOutputs ?? []) {
    const artifact: TurnArtifact = {
      path: summary.path,
      kind: artifactKind(summary.path) ?? "file",
      executionRoot: summary.executionRoot,
      version: summary.version,
      sizeBytes: summary.sizeBytes,
      runId: summary.runId,
      itemId: summary.itemId,
      ...(summary.title !== undefined ? { title: summary.title } : {}),
    };
    latest.set(artifactKey(artifact), artifact);
  }
  for (const item of items) {
    for (const artifact of itemDeclaredOutputs(item)) {
      latest.set(artifactKey(artifact), artifact);
    }
  }
  return [...latest.values()];
}

export function useCompleteSessionItems(
  sessionId: string | undefined,
  currentItems: Item[],
  previousItemId: string | undefined,
  currentRuns?: Run[],
  enabled = true,
): { items: Item[]; runs: Run[]; loading: boolean; error?: string } {
  const [olderItems, setOlderItems] = useState<Item[]>([]);
  const [olderRuns, setOlderRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(Boolean(previousItemId && enabled));
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setOlderItems([]);
    setOlderRuns([]);
    setError(undefined);
    if (!enabled || !sessionId || !previousItemId) {
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    void (async () => {
      let cursor: string | undefined = previousItemId;
      const pages: Item[] = [];
      const runPages: Run[] = [];
      try {
        while (active && cursor) {
          const page = await window.eidosRuntime.readSession(sessionId, { itemLimit: 200, beforeItemId: cursor });
          pages.unshift(...page.items);
          if (page.runs) runPages.unshift(...page.runs);
          if (!page.previousItemId || page.previousItemId === cursor) break;
          cursor = page.previousItemId;
        }
        if (active) {
          const uniqueItems = new Map(pages.map((item) => [item.id, item]));
          const uniqueRuns = new Map(runPages.map((run) => [run.id, run]));
          setOlderItems([...uniqueItems.values()]);
          setOlderRuns([...uniqueRuns.values()]);
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : t("更早的结果暂时无法读取。"));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [enabled, previousItemId, sessionId]);

  const items = useMemo(() => {
    if (olderItems.length === 0) return currentItems;
    const merged = new Map([...olderItems, ...currentItems].map((item) => [item.id, item]));
    return [...merged.values()];
  }, [currentItems, olderItems]);

  const runs = useMemo(() => {
    const base = currentRuns ?? EMPTY_RUNS;
    if (olderRuns.length === 0) return base;
    const merged = new Map([...olderRuns, ...base].map((run) => [run.id, run]));
    return [...merged.values()];
  }, [currentRuns, olderRuns]);

  return { items, runs, loading, ...(error ? { error } : {}) };
}

function artifactSubtitle(artifact: TurnArtifact): string {
  const format = (fileExtension(artifact.path) || (artifact.kind === "pdf" ? "pdf" : "")).toUpperCase();
  const name = fileName(artifact.path);
  const parts: string[] = [];
  if (format) parts.push(format);
  if (artifact.title) parts.push(name);
  return parts.join(" · ");
}

function artifactOpenItems(
  artifact: TurnArtifact,
  actions: ReturnType<typeof useArtifacts>,
  openBuiltInPreview: () => void,
  openExternal: () => void,
  showInFinder?: () => void,
): DropdownMenuItem[] {
  const items: DropdownMenuItem[] = [];
  if (!isOfficeArtifact(artifact.path) && actions?.openFile) {
    items.push({
      key: "preview",
      label: artifact.kind === "file" ? t("打开文件") : artifact.kind === "spreadsheet" ? t("文本预览") : t("内置预览"),
      icon: <PreviewIcon />,
      onClick: openBuiltInPreview,
    });
  }
  if (actions?.openExternal) {
    items.push({
      key: "external",
      label: t("系统应用打开"),
      icon: <ExternalLinkIcon />,
      onClick: openExternal,
    });
  }
  if (actions?.showInFinder && showInFinder) {
    items.push({
      key: "finder",
      label: t(revealFileLabel),
      icon: <FinderIcon />,
      onClick: showInFinder,
    });
  }
  return items;
}

function ArtifactCard({ artifact, compact = false }: { artifact: TurnArtifact; compact?: boolean }) {
  const actions = useArtifacts();
  const displayName = artifact.title || fileName(artifact.path);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const [previewVersion, setPreviewVersion] = useState<string>();
  const openSequence = useRef(0);
  const wrongWorkspace = Boolean(actions && artifact.executionRoot !== actions.executionRoot);
  const [imageOpen, setImageOpen] = useState(false);
  const [htmlOpenPending, setHtmlOpenPending] = useState(false);
  const [htmlOpenHandled, setHtmlOpenHandled] = useState(false);
  const previewPath = !wrongWorkspace && (imageOpen || htmlOpenPending)
    ? artifact.path
    : undefined;
  const { url: previewUrl, error: previewError } = usePreviewUrl(previewPath, previewVersion);

  useEffect(() => {
    setOpening(false);
    setOpenError(undefined);
    setImageOpen(false);
    setHtmlOpenPending(false);
    return () => { openSequence.current += 1; };
  }, [actions?.sessionId, actions?.executionRoot, artifact.itemId, artifact.version]);

  useEffect(() => {
    if (!htmlOpenPending || htmlOpenHandled || wrongWorkspace || !actions) return;
    if (previewUrl) {
      setHtmlOpenHandled(true);
      actions.openBrowser(previewUrl);
    } else if (previewError) {
      setOpenError(previewError);
      setHtmlOpenPending(false);
    }
  }, [actions, htmlOpenHandled, htmlOpenPending, previewError, previewUrl, wrongWorkspace]);

  const open = async (external = false) => {
    if (!actions || wrongWorkspace || opening) return;
    const sequence = ++openSequence.current;
    setOpening(true);
    setOpenError(undefined);
    setHtmlOpenPending(false);
    try {
      const preview = await window.eidosRuntime.readWorkspaceFilePreview(actions.sessionId, artifact.path);
      if (sequence !== openSequence.current) return;
      if (preview.version && preview.version !== artifact.version) {
        actions.showToast?.(t("文件已在声明后变化，打开的是当前版本。"), "warning");
      }
      setPreviewVersion(preview.version);
      if (external || isOfficeArtifact(artifact.path) || preview.kind === "unavailable") {
        if (!actions.openExternal) throw new Error(t("当前没有系统应用打开入口。"));
        await actions.openExternal(artifact.path);
      } else if (preview.kind === "image") {
        setImageOpen(true);
      } else if (preview.kind === "html") {
        setHtmlOpenHandled(false);
        setHtmlOpenPending(true);
      } else {
        actions.openFile(artifact.path);
      }
    } catch (error) {
      if (sequence === openSequence.current) setOpenError(
        t("无法打开文件。{{message}}", { message: error instanceof Error ? error.message : t("文件可能已删除或无法访问。") }),
      );
    } finally {
      if (sequence === openSequence.current) setOpening(false);
    }
  };
  const revealInFinder = async () => {
    if (!actions || wrongWorkspace || opening) return;
    const sequence = ++openSequence.current;
    setOpening(true);
    setOpenError(undefined);
    try {
      if (!actions.showInFinder) throw new Error(t("当前没有{{revealFileLabel}}入口。", { revealFileLabel: t(revealFileLabel) }));
      await actions.showInFinder(artifact.path);
    } catch (error) {
      if (sequence === openSequence.current) setOpenError(
        t("无法{{revealFileLabel}}文件。{{message}}", { revealFileLabel: t(revealFileLabel), message: error instanceof Error ? error.message : t("文件可能已删除或无法访问。") })
      );
    } finally {
      if (sequence === openSequence.current) setOpening(false);
    }
  };
  const openItems = artifactOpenItems(
    artifact,
    actions,
    () => { void open(); },
    () => { void open(true); },
    () => { void revealInFinder(); },
  );
  const displayPath = displayFilePath(artifact.path, artifact.executionRoot || actions?.executionRoot);
  const subtitle = artifactSubtitle(artifact);
  const compactUnavailable = compact && Boolean(openError);
  const compactWrongWorkspace = compact && !compactUnavailable && wrongWorkspace;
  const buttonTitle = compactUnavailable
    ? t("{{displayPath}}（文件已删除或无法访问）", { displayPath })
    : compactWrongWorkspace
      ? t("{{displayPath}}（此产物属于其他执行目录）", { displayPath })
      : displayPath;
  return (
    <>
      <article
        className={`artifact-result-card${compact ? " artifact-result-card--compact" : ""}${compactUnavailable ? " artifact-result-card--unavailable" : ""}${compactWrongWorkspace ? " artifact-result-card--wrong-workspace" : ""}`}
      >
        <Tooltip content={buttonTitle} className="eidos-link-tooltip">
          <button
            type="button"
            className="artifact-result-card__main"
            disabled={!actions || wrongWorkspace || opening || compactUnavailable}
            onClick={() => { void open(); }}
            title={buttonTitle}
            aria-label={t("打开 {{displayName}}", { displayName })}
          >
            <span className="artifact-result-card__icon" aria-hidden="true">
              <WorkspaceFileIcon name={artifact.path} size={compact ? 15 : 16} />
            </span>
            <span className="artifact-result-card__copy">
              <strong>{displayName}</strong>
              {!compact && subtitle && <small>{subtitle}</small>}
            </span>
            {compact && (
              compactUnavailable
                ? null
                : compactWrongWorkspace
                  ? <span className="environment-popover__tag environment-popover__tag--warning">{t("其他目录")}</span>
                  : (
                    <svg className="environment-popover__chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m6 3.5 4.5 4.5L6 12.5" />
                    </svg>
                  )
            )}
          </button>
        </Tooltip>
        {!compact && !wrongWorkspace && !opening && openItems.length > 0 && (
          <DropdownMenu
            trigger={t("打开方式")}
            label={t("{{fileName}} 的打开方式", { fileName: fileName(artifact.path) })}
            className="artifact-result-card__menu"
            items={openItems}
          />
        )}
      </article>
      {!compact && (wrongWorkspace || openError) && <p className="turn-result-card__note" role={openError ? "alert" : "status"}>
        {wrongWorkspace ? t("此产物属于其他执行目录，当前工作区无法打开。") : openError}
      </p>}
      {imageOpen && (
        <ImageLightbox
          images={[{ name: displayName, url: previewUrl, status: previewError || t("正在读取图片预览…"), failed: Boolean(previewError) }]}
          onClose={() => setImageOpen(false)}
        />
      )}
    </>
  );
}

function ChangeStats({ additions, deletions }: { additions: number | undefined; deletions: number | undefined }) {
  return additions === undefined || deletions === undefined
    ? <span className="turn-result__stats turn-result__stats--unknown">{t("行数未完整统计")}</span>
    : <Tooltip content={t("本轮开始到结束的净变化。")}>
        <span className="turn-result__stats" title={t("本轮开始到结束的净变化。")}><ins className="git-review-stat">+{additions}</ins><del className="git-review-stat">-{deletions}</del></span>
      </Tooltip>;
}

function ChangePath({ path }: { path: string }) {
  const name = fileName(path);
  const directory = path.slice(0, Math.max(0, path.length - name.length));
  return <span className="turn-result__path"><span className="turn-result__directory">{directory}</span><strong>{name}</strong></span>;
}

function TextChangeCard({ projection }: { projection: TurnResultProjection }) {
  const actions = useArtifacts();
  const [expanded, setExpanded] = useState(false);
  const files = expanded ? projection.textChanges : projection.textChanges.slice(0, 3);
  const hidden = projection.textChanges.length - files.length;
  const first = projection.textChanges[0];
  if (!first) return null;
  const isSingle = projection.textChanges.length === 1;
  const title = isSingle ? t("已编辑 {{fileName}}", { fileName: fileName(first.path) }) : t("已编辑 {{count}} 个文件", { count: projection.textChanges.length });
  const undoReason = t("当前会话没有可精确恢复本轮修改的检查点。");
  const review = (change?: TurnTextChange) => {
    if (!actions?.openReview) return;
    actions.openReview({ runId: projection.runId, ...(change ? { path: change.path, itemId: change.itemId } : {}) });
  };
  const canReview = Boolean(actions?.openReview);
  return (
    <article className={`turn-result-card turn-result-card--changes${isSingle ? " turn-result-card--single" : ""}`}>
      <header className="turn-result-card__header">
        <Tooltip content={t("打开文本修改审查")}>
          <button
            type="button"
            className="turn-result-card__main"
            disabled={!canReview}
            onClick={() => review(isSingle ? first : undefined)}
            title={t("打开文本修改审查")}
            aria-label={title}
          >
            <span className="turn-result-card__icon" aria-hidden="true"><WorkspaceFileIcon name={first.path} /></span>
            <span className="turn-result-card__title">
              <strong>{title}</strong>
              <ChangeStats additions={projection.additions} deletions={projection.deletions} />
            </span>
          </button>
        </Tooltip>
        <div className="turn-result-card__actions">
          <Tooltip content={undoReason}>
            <Button variant="ghost" size="small" className="turn-result-card__undo" disabled title={undoReason}>{t("撤销")}</Button>
          </Tooltip>
          <Tooltip content={canReview ? t("在右侧打开本轮修改") : t("当前会话没有可用的文本审查面板。")}>
            <Button
              variant="secondary"
              size="small"
              className="turn-result-card__review"
              disabled={!canReview}
              title={canReview ? t("在右侧打开本轮修改") : t("当前会话没有可用的文本审查面板。")}
              onClick={() => review()}
            >
              {t("审核")}
            </Button>
          </Tooltip>
        </div>
      </header>
      {projection.textChanges.length > 1 && (
        <>
          <div className="turn-result-card__files">
            {files.map((change) => (
              <Tooltip key={`${change.path}:${change.itemId}`} content={t("审核 {{path}}", { path: change.path })}>
                <button type="button" className="turn-result-file" onClick={() => review(change)} title={t("审核 {{path}}", { path: change.path })} aria-label={t("审核 {{path}}", { path: change.path })}>
                  <ChangePath path={change.path} />
                  <ChangeStats additions={change.additions} deletions={change.deletions} />
                </button>
              </Tooltip>
            ))}
          </div>
          {(hidden > 0 || expanded) && (
            <button type="button" className="turn-result-card__more" onClick={() => setExpanded((value) => !value)}>
              {expanded ? t("收起文件") : t("再显示 {{count}} 个文件", { count: hidden })}
            </button>
          )}
        </>
      )}
      {projection.textChanges.some((change) => change.state !== "committed") && (
        <p className="turn-result-card__note">{t("本轮包含未完整提交或结果未知的文件修改。")}</p>
      )}
    </article>
  );
}

const ARTIFACT_COLLAPSE_THRESHOLD = 1;

export function TurnResults({
  run,
  items,
  showTextChanges = true,
  className,
}: {
  run: Run;
  items: Item[];
  showTextChanges?: boolean;
  className?: string;
}) {
  const projection = useMemo(() => projectTurnResults(items, run.id), [items, run.id]);
  const [artifactsExpanded, setArtifactsExpanded] = useState(false);

  if (!projection.artifacts.length && (!showTextChanges || !projection.textChanges.length)) return null;

  const hasMoreArtifacts = projection.artifacts.length > ARTIFACT_COLLAPSE_THRESHOLD;
  const displayedArtifacts = artifactsExpanded || !hasMoreArtifacts
    ? projection.artifacts
    : projection.artifacts.slice(0, ARTIFACT_COLLAPSE_THRESHOLD);
  const hiddenArtifactsCount = projection.artifacts.length - displayedArtifacts.length;

  return (
    <section className={`turn-results${className ? ` ${className}` : ""}`} aria-label={t("本轮结果")}>
      {projection.artifacts.length > 0 && (
        <div
          className={`turn-results__artifacts${
            hasMoreArtifacts && !artifactsExpanded ? " turn-results__artifacts--collapsible" : ""
          }`}
        >
          {displayedArtifacts.map((artifact) => <ArtifactCard artifact={artifact} key={artifactKey(artifact)} />)}
          {hasMoreArtifacts && !artifactsExpanded && (
            <button
              type="button"
              className="turn-results__more-artifacts"
              onClick={() => setArtifactsExpanded(true)}
            >
              <span>{t("展开其余 {{count}} 个产物", { count: hiddenArtifactsCount })}</span>
              <ChevronDownIcon
                className="turn-results__more-artifacts-icon"
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      )}
      {showTextChanges && projection.textChanges.length > 0 && <TextChangeCard projection={projection} />}
    </section>
  );
}

function OutputLoadingSpinner() {
  return (
    <svg className="environment-popover__spinner" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" opacity="0.22" />
      <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" />
    </svg>
  );
}

export function OutputContent({ artifacts, loading = false, error }: {
  artifacts: TurnArtifact[];
  loading?: boolean;
  error?: string | undefined;
}) {
  if (artifacts.length === 0 && !loading && !error) return null;

  if (artifacts.length === 0) {
    return (
      <section className="environment-popover__section environment-output" aria-label={t("输出内容")}>
        {loading ? (
          <div className="environment-popover__status" role="status">
            <OutputLoadingSpinner />
            <span>{t("正在读取更早的输出…")}</span>
          </div>
        ) : (
          <div className="environment-popover__status environment-popover__status--error" role="alert">
            {t("更早的输出暂时无法读取：{{error}}", { error })}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="environment-popover__section environment-output" aria-label={t("输出内容")}>
      <div className="environment-popover__eyebrow">
        <span className="environment-popover__eyebrow-label">{t("输出内容")}</span>
        <span className="environment-popover__eyebrow-meta">
          {loading && <OutputLoadingSpinner />}
          <span className="environment-popover__count">{artifacts.length}</span>
        </span>
      </div>
      {error && (
        <div className="environment-popover__status environment-popover__status--error" role="alert">
          {t("更早的输出暂时无法读取：{{error}}", { error })}
        </div>
      )}
      <div className="environment-output__list">
        {artifacts.map((artifact) => <ArtifactCard artifact={artifact} compact key={artifactKey(artifact)} />)}
      </div>
    </section>
  );
}
