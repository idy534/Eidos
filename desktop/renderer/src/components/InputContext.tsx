import { revealFileLabel } from "../platform.js";
import { createContext, Fragment, useCallback, useContext, useEffect, useId, useRef, useState, type MutableRefObject, type ReactNode, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { pastedTextFitsReference, type InputPrepareRequest, type InputPreview, type InputReference } from "../../../shared/input-context.js";
import { buildExcerptLabel, formatAnchoredExcerptSource } from "../../../shared/excerpt-annotations.js";
import { isInlineReference, isShelfReference, parseInlineSegments } from "../../../shared/inline-references.js";
import { formatDegradationNotice, type QueryClipboardPayload } from "../../../shared/query-clipboard.js";
import { readSelectionAnchorFromDocument } from "../excerpt-dom.js";
import { resolvePastedQueryReferences } from "../query-clipboard.js";
import type { McpServerRecord, SkillListScope } from "../contracts.js";
import { runtimeBusinessCode, userFacingError } from "../session-state.js";
import { ExcerptReferenceStrip, SentExcerptCards } from "./ExcerptAnnotations.js";
import { ImageLightbox } from "./ImageLightbox.js";
import { ToastContainer } from "./ToastContainer.js";
import { FileIcon, FolderIcon, AgentIcon, SkillIcon, ServerIcon, PuzzleIcon, ChatHistoryIcon } from "./InputPicker.js";
import { AgentDefinitionDialog } from "./AgentDefinitionDialog.js";
import { McpDetailDialog } from "./settings/McpDetailDialog.js";
import { SkillDetailDialog } from "./settings/SkillDetailDialog.js";
import { t } from "../../../shared/i18n/index.js";

export { isInlineReference, isShelfReference };

export interface InputEditorSelectionBridge {
  getSelectionRange(): { start: number; end: number } | undefined;
  onInsertedCaret(offset: number): void;
}

export interface InputContextActions {
  add(request: InputPrepareRequest, range?: { start: number; end: number }): Promise<void>;
}

export interface ExcerptPreviewEntry {
  text: string;
  comment?: string | undefined;
}

interface InputContextValue {
  sessionId: string;
  workspaceRoot: string;
  workspaceRoots: readonly string[];
  workspaceRevision: string | undefined;
  projectId: string | undefined;
  busy: boolean;
  error: string | undefined;
  notice?: string | undefined;
  clearError?: () => void;
  clearNotice?: () => void;
  add(request: InputPrepareRequest, range?: { start: number; end: number }): Promise<void>;
  addExcerpt(request: InputPrepareRequest, options?: { openComment?: boolean }): Promise<InputReference | null>;
  updateExcerptComment(
    reference: InputReference,
    nextComment: string,
    onReplaceOverride?: (oldId: string, nextReference: InputReference) => void,
  ): Promise<InputReference | null>;
  ensureExcerptPreview(id: string): Promise<ExcerptPreviewEntry | undefined>;
  excerptPreviews: Readonly<Record<string, ExcerptPreviewEntry>>;
  currentReferences: readonly InputReference[];
  activeCommentReferenceId: string | undefined;
  setActiveCommentReferenceId: (id: string | undefined) => void;
  inspectedReferenceId: string | undefined;
  setInspectedReferenceId: (id: string | undefined) => void;
  hoveredReferenceId: string | undefined;
  setHoveredReferenceId: (id: string | undefined) => void;
  recalledReference: InputReference | undefined;
  setRecalledReference: (reference: InputReference | undefined) => void;
  paths(paths: string[]): Promise<void>;
  /** Like `paths`, for pasted files: a rejected image file is retried as a clipboard image. */
  pastePaths(paths: string[]): Promise<void>;
  paste(): Promise<void>;
  pasteQuery?: ((payload: QueryClipboardPayload, range?: { start: number; end: number }) => Promise<void>) | undefined;
  /** Keeps a long pasted text as a session reference instead of message text. */
  pasteText(text: string): Promise<void>;
  settings(section?: string): void;
  reuse(reference: InputReference): void;
  navigateToSession?: ((sessionId: string) => void) | undefined;
  registerEditor?: ((bridge: InputEditorSelectionBridge) => () => void) | undefined;
}
const Context = createContext<InputContextValue | null>(null);

/** Where project Skills come from: the Session, or for a draft its Project. */
export function skillListScope(sessionId: string | undefined, projectId: string | undefined): SkillListScope | undefined {
  if (sessionId && !sessionId.startsWith("draft-")) return { sessionId };
  return projectId ? { projectId } : undefined;
}
const PASTED_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|tiff?|bmp)$/i;
export const useInputContext = () => useContext(Context);

export function InputContextProvider({
  sessionId,
  workspaceRoot,
  workspaceRoots,
  workspaceRevision,
  projectId,
  ready,
  onAdd,
  onReplace,
  onInsert,
  onPasteQuery,
  currentText,
  currentReferences,
  onSettings,
  onNavigateToSession,
  actionsRef,
  onEditorMountedChange,
  children,
}: {
  sessionId: string | undefined;
  workspaceRoot: string | undefined;
  workspaceRoots?: readonly string[] | undefined;
  workspaceRevision?: string | undefined;
  projectId?: string | undefined;
  ready: boolean;
  onAdd(id: string, reference: InputReference): void;
  onReplace?: ((id: string, oldReferenceId: string, nextReference: InputReference) => void) | undefined;
  onInsert?: ((id: string, reference: InputReference, range?: { start: number; end: number }) => number | undefined) | undefined;
  onPasteQuery?: ((
    id: string,
    pasted: { text: string; references: readonly InputReference[] },
    range?: { start: number; end: number },
  ) => { caretOffset: number; overflowDegradedCount: number } | undefined) | undefined;
  currentText?: string | undefined;
  currentReferences?: readonly InputReference[] | undefined;
  onSettings(section?: string): void;
  onNavigateToSession?: ((sessionId: string) => void) | undefined;
  actionsRef?: MutableRefObject<InputContextActions | null> | undefined;
  onEditorMountedChange?: ((mounted: boolean) => void) | undefined;
  children: ReactNode;
}) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [notices, setNotices] = useState<Record<string, string | undefined>>({});
  const [excerptPreviews, setExcerptPreviews] = useState<Record<string, ExcerptPreviewEntry>>({});
  const [activeCommentReferenceId, setActiveCommentReferenceId] = useState<string | undefined>(undefined);
  const [inspectedReferenceId, setInspectedReferenceId] = useState<string | undefined>(undefined);
  const [hoveredReferenceId, setHoveredReferenceId] = useState<string | undefined>(undefined);
  const [recalledReference, setRecalledReference] = useState<InputReference | undefined>(undefined);
  const excerptPreviewRef = useRef(excerptPreviews);
  excerptPreviewRef.current = excerptPreviews;
  const excerptInFlightRef = useRef(new Map<string, Promise<ExcerptPreviewEntry | undefined>>());
  const addRef = useRef(onAdd);
  addRef.current = onAdd;
  const replaceRef = useRef(onReplace);
  replaceRef.current = onReplace;
  const insertRef = useRef(onInsert);
  insertRef.current = onInsert;
  const pasteQueryRef = useRef(onPasteQuery);
  pasteQueryRef.current = onPasteQuery;
  const currentTextRef = useRef(currentText);
  currentTextRef.current = currentText;
  const currentReferencesRef = useRef(currentReferences);
  currentReferencesRef.current = currentReferences;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const editorBridgeRef = useRef<InputEditorSelectionBridge | null>(null);
  const editorMountedChangeRef = useRef(onEditorMountedChange);
  editorMountedChangeRef.current = onEditorMountedChange;
  const pasteGenerationRef = useRef(0);
  const pasteApplyCountRef = useRef(0);
  const lastPasteCaretRef = useRef<number | null>(null);

  useEffect(() => {
    pasteGenerationRef.current += 1;
    lastPasteCaretRef.current = null;
    setActiveCommentReferenceId(undefined);
    setInspectedReferenceId(undefined);
    setHoveredReferenceId(undefined);
    setRecalledReference(undefined);
  }, [sessionId]);

  useEffect(() => {
    lastPasteCaretRef.current = null;
  }, [currentText]);

  const commitReference = useCallback((
    owner: string,
    reference: InputReference,
    explicitRange?: { start: number; end: number },
  ) => {
    if (insertRef.current && isInlineReference(reference)) {
      const range =
        explicitRange
        ?? (owner === sessionIdRef.current ? editorBridgeRef.current?.getSelectionRange() : undefined);
      const caretOffset = insertRef.current(owner, reference, range);
      if (caretOffset !== undefined && owner === sessionIdRef.current) {
        editorBridgeRef.current?.onInsertedCaret(caretOffset);
      }
      return;
    }
    addRef.current(owner, reference);
  }, []);

  const work = useCallback(async (
    run: () => Promise<InputReference | null>,
    clearError = true,
    explicitRange?: { start: number; end: number },
  ) => {
    if (!sessionId) return;
    if (!ready) { setErrors((previous) => ({ ...previous, [sessionId]: t("草稿尚未恢复，请稍后再添加引用。") })); return; }
    const owner = sessionId;
    setCounts((previous) => ({ ...previous, [owner]: (previous[owner] ?? 0) + 1 }));
    if (clearError) setErrors((previous) => ({ ...previous, [owner]: undefined }));
    try {
      const reference = await run();
      if (reference) commitReference(owner, reference, explicitRange);
    } catch (error) {
      setErrors((previous) => ({ ...previous, [owner]: userFacingError(error) }));
    } finally {
      setCounts((previous) => ({ ...previous, [owner]: Math.max(0, (previous[owner] ?? 1) - 1) }));
    }
  }, [sessionId, ready, commitReference]);

  const add = useCallback((request: InputPrepareRequest, range?: { start: number; end: number }) => work(
    () => window.eidosRuntime.prepareInput({ ...request, ...skillListScope(sessionId, projectId) }),
    true,
    range,
  ), [work, sessionId, projectId]);

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = { add };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, add]);

  const ensureExcerptPreview = useCallback(async (id: string): Promise<ExcerptPreviewEntry | undefined> => {
    const cached = excerptPreviewRef.current[id];
    if (cached) return cached;
    const inflight = excerptInFlightRef.current.get(id);
    if (inflight) return inflight;
    if (typeof window.eidosRuntime?.readInput !== "function") return undefined;

    const promise = window.eidosRuntime.readInput(id).then(
      (preview) => {
        const entry: ExcerptPreviewEntry = {
          text: preview.text,
          ...(preview.comment ? { comment: preview.comment } : {}),
        };
        setExcerptPreviews((previous) => ({ ...previous, [id]: entry }));
        return entry;
      },
      () => undefined,
    ).finally(() => {
      excerptInFlightRef.current.delete(id);
    });
    excerptInFlightRef.current.set(id, promise);
    return promise;
  }, []);

  const addExcerpt = useCallback(async (
    request: InputPrepareRequest,
    options?: { openComment?: boolean },
  ): Promise<InputReference | null> => {
    if (!sessionId) return null;
    if (!ready) {
      setErrors((previous) => ({ ...previous, [sessionId]: t("草稿尚未恢复，请稍后再添加引用。") }));
      return null;
    }
    const owner = sessionId;
    setCounts((previous) => ({ ...previous, [owner]: (previous[owner] ?? 0) + 1 }));
    setErrors((previous) => ({ ...previous, [owner]: undefined }));
    try {
      const reference = await window.eidosRuntime.prepareInput({
        ...request,
        kind: "excerpt",
        ...(sessionId && !sessionId.startsWith("draft-") ? { sessionId } : {}),
      });
      const entry: ExcerptPreviewEntry = {
        text: request.text ?? reference.label,
        ...(request.comment?.trim() ? { comment: request.comment.trim() } : {}),
      };
      setExcerptPreviews((previous) => ({ ...previous, [reference.id]: entry }));
      commitReference(owner, reference);
      if (options?.openComment && owner === sessionIdRef.current) {
        setActiveCommentReferenceId(reference.id);
      }
      return reference;
    } catch (error) {
      setErrors((previous) => ({ ...previous, [owner]: userFacingError(error) }));
      return null;
    } finally {
      setCounts((previous) => ({ ...previous, [owner]: Math.max(0, (previous[owner] ?? 1) - 1) }));
    }
  }, [sessionId, ready, commitReference]);

  const updateExcerptComment = useCallback(async (
    reference: InputReference,
    nextComment: string,
    onReplaceOverride?: (oldId: string, nextReference: InputReference) => void,
  ): Promise<InputReference | null> => {
    if (!sessionId) return null;
    if (!ready) {
      setErrors((previous) => ({ ...previous, [sessionId]: t("草稿尚未恢复，请稍后再编辑评论。") }));
      return null;
    }
    const owner = sessionId;
    const trimmedComment = nextComment.trim();
    const cached = excerptPreviewRef.current[reference.id] ?? await ensureExcerptPreview(reference.id);
    const text = cached?.text ?? reference.label;
    setCounts((previous) => ({ ...previous, [owner]: (previous[owner] ?? 0) + 1 }));
    setErrors((previous) => ({ ...previous, [owner]: undefined }));
    try {
      const nextReference = await window.eidosRuntime.prepareInput({
        kind: "excerpt",
        source: reference.source,
        label: reference.label,
        text,
        ...(trimmedComment ? { comment: trimmedComment } : {}),
        ...(sessionId && !sessionId.startsWith("draft-") ? { sessionId } : {}),
      });
      setExcerptPreviews((previous) => ({
        ...previous,
        [nextReference.id]: {
          text,
          ...(trimmedComment ? { comment: trimmedComment } : {}),
        },
      }));
      if (onReplaceOverride) {
        onReplaceOverride(reference.id, nextReference);
      } else if (replaceRef.current) {
        replaceRef.current(owner, reference.id, nextReference);
      } else {
        addRef.current(owner, nextReference);
      }
      setActiveCommentReferenceId((current) => (current === reference.id ? nextReference.id : current));
      return nextReference;
    } catch (error) {
      setErrors((previous) => ({ ...previous, [owner]: userFacingError(error) }));
      return null;
    } finally {
      setCounts((previous) => ({ ...previous, [owner]: Math.max(0, (previous[owner] ?? 1) - 1) }));
    }
  }, [sessionId, ready, ensureExcerptPreview]);

  const preparePaths = useCallback(async (paths: string[], pasted: boolean) => {
    if (paths.length > 20) {
      if (sessionId) setErrors((previous) => ({ ...previous, [sessionId]: t("一次最多添加 20 个引用。") }));
      return;
    }
    // Each selection is prepared in order; a failure never discards accepted files.
    if (sessionId) setErrors((previous) => ({ ...previous, [sessionId]: undefined }));
    for (const source of paths) await work(async () => {
      try {
        return await window.eidosRuntime.prepareInput({ kind: "file", source, ...(sessionId && !sessionId.startsWith("draft-") ? { sessionId } : {}) });
      } catch (error) {
        // A pasted image file the file checks reject (other owner, hard link,
        // WebP named .jpg, removed temp file) is retried through Main as a
        // private clipboard copy. Other failures keep the original error.
        if (!pasted || !PASTED_IMAGE_PATH.test(source) || runtimeBusinessCode(error) !== "INVALID_PARAMS") throw error;
        const reference = await window.eidosRuntime.pasteInputImage(source).catch(() => null);
        if (!reference) throw error;
        return reference;
      }
    }, false);
  }, [work, sessionId]);
  const paths = useCallback((paths: string[]) => preparePaths(paths, false), [preparePaths]);
  const pasteText = useCallback(async (text: string) => {
    if (!sessionId) return;
    if (!pastedTextFitsReference(text)) {
      setErrors((previous) => ({ ...previous, [sessionId]: t("粘贴的文本太长，请保存为文件后再添加。") }));
      return;
    }
    const existing = (currentReferencesRef.current ?? []).filter((reference) => reference.kind === "text").length;
    await work(() => window.eidosRuntime.prepareInput({
      kind: "text",
      source: "clipboard:text",
      origin: "clipboard",
      label: t("粘贴文本 {{existing}}.txt", { existing: existing + 1 }),
      text,
      ...(!sessionId.startsWith("draft-") ? { sessionId } : {}),
    }));
  }, [work, sessionId]);
  const pastePaths = useCallback((paths: string[]) => preparePaths(paths, true), [preparePaths]);

  const registerEditor = useCallback((bridge: InputEditorSelectionBridge) => {
    const wasMounted = editorBridgeRef.current !== null;
    editorBridgeRef.current = bridge;
    if (!wasMounted) {
      editorMountedChangeRef.current?.(true);
    }
    return () => {
      if (editorBridgeRef.current === bridge) {
        editorBridgeRef.current = null;
        editorMountedChangeRef.current?.(false);
      }
    };
  }, []);

  useEffect(() => window.eidosRuntime?.onInputQuote?.((text) => {
    const anchor = readSelectionAnchorFromDocument();
    if (anchor) {
      window.getSelection()?.removeAllRanges();
      void addExcerpt(
        {
          kind: "excerpt",
          source: formatAnchoredExcerptSource(sessionId ?? "", anchor.itemId, anchor.startOffset, anchor.endOffset),
          label: buildExcerptLabel(anchor.text),
          text: anchor.text,
        },
        { openComment: true },
      );
      return;
    }
    void addExcerpt(
      {
        kind: "excerpt",
        source: `session:${sessionId ?? ""}:selection`,
        label: buildExcerptLabel(text),
        text,
      },
      { openComment: false },
    );
  }), [sessionId, addExcerpt]);

  const clearError = useCallback(() => {
    if (sessionId) {
      setErrors((previous) => ({ ...previous, [sessionId]: undefined }));
    }
  }, [sessionId]);

  const clearNotice = useCallback(() => {
    if (sessionId) {
      setNotices((previous) => ({ ...previous, [sessionId]: undefined }));
    }
  }, [sessionId]);

  const applyResolvedQuery = useCallback((
    owner: string,
    text: string,
    refs: readonly InputReference[],
    degradedCount: number,
    explicitRange?: { start: number; end: number },
  ) => {
    if (!pasteQueryRef.current) return;
    const range =
      explicitRange
      ?? (owner === sessionIdRef.current ? editorBridgeRef.current?.getSelectionRange() : undefined);
    const outcome = pasteQueryRef.current(owner, { text, references: refs }, range);
    if (!outcome) return;
    pasteApplyCountRef.current += 1;
    if (owner === sessionIdRef.current) {
      lastPasteCaretRef.current = outcome.caretOffset;
      editorBridgeRef.current?.onInsertedCaret(outcome.caretOffset);
    }
    const noticeText = formatDegradationNotice(degradedCount, outcome.overflowDegradedCount);
    if (noticeText) {
      setNotices((previous) => ({ ...previous, [owner]: noticeText }));
    }
  }, []);

  const pasteQuery = useCallback(async (
    payload: QueryClipboardPayload,
    explicitRange?: { start: number; end: number },
  ) => {
    if (!sessionId || !pasteQueryRef.current) return;
    if (!ready) {
      setErrors((previous) => ({ ...previous, [sessionId]: t("草稿尚未恢复，请稍后再添加引用。") }));
      return;
    }
    const owner = sessionId;
    const generation = pasteGenerationRef.current;
    const baseText = currentTextRef.current;
    const initialRange = explicitRange ?? editorBridgeRef.current?.getSelectionRange();
    const startApplyCount = pasteApplyCountRef.current;
    setNotices((previous) => ({ ...previous, [owner]: undefined }));
    const exemptReferenceIds = new Set(
      (currentReferencesRef.current ?? [])
        .filter((reference) => reference.status !== "selection" && reference.kind !== "history")
        .map((reference) => reference.id),
    );
    if (payload.references.every((reference) => exemptReferenceIds.has(reference.id))) {
      applyResolvedQuery(owner, payload.text, payload.references, 0, initialRange);
      return;
    }
    setCounts((previous) => ({ ...previous, [owner]: (previous[owner] ?? 0) + 1 }));
    try {
      const resolved = await resolvePastedQueryReferences(payload, { exemptReferenceIds, skillScope: skillListScope(sessionId, projectId) });
      if (owner !== sessionIdRef.current || generation !== pasteGenerationRef.current) return;
      let effectiveRange = initialRange;
      if (pasteApplyCountRef.current !== startApplyCount && lastPasteCaretRef.current !== null) {
        effectiveRange = { start: lastPasteCaretRef.current, end: lastPasteCaretRef.current };
      } else if (baseText !== undefined && currentTextRef.current !== baseText) {
        effectiveRange = editorBridgeRef.current?.getSelectionRange();
      }
      applyResolvedQuery(owner, resolved.text, resolved.references, resolved.degradedCount, effectiveRange);
    } finally {
      setCounts((previous) => ({ ...previous, [owner]: Math.max(0, (previous[owner] ?? 1) - 1) }));
    }
  }, [sessionId, projectId, ready, applyResolvedQuery]);

  return <Context.Provider value={sessionId ? {
    sessionId, workspaceRoot: workspaceRoot ?? "", workspaceRoots: workspaceRoots ?? (workspaceRoot ? [workspaceRoot] : []), workspaceRevision, projectId, busy: Boolean(counts[sessionId]), error: errors[sessionId], notice: notices[sessionId], clearError, clearNotice, add, addExcerpt, updateExcerptComment, ensureExcerptPreview, excerptPreviews, currentReferences: currentReferences ?? [], activeCommentReferenceId, setActiveCommentReferenceId, inspectedReferenceId, setInspectedReferenceId, hoveredReferenceId, setHoveredReferenceId, recalledReference, setRecalledReference, paths, pastePaths,
    paste: () => work(() => window.eidosRuntime.pasteInputImage()),
    pasteQuery: onPasteQuery ? pasteQuery : undefined,
    pasteText,
    settings: onSettings,
    reuse: (reference) => { if (ready) commitReference(sessionId, reference); },
    navigateToSession: onNavigateToSession,
    registerEditor,
  } : null}>{children}</Context.Provider>;
}

export function InputDropZone({ children }: { children: ReactNode }) {
  const context = useInputContext();
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  function files(event: DragEvent): boolean { return event.dataTransfer.types.includes("Files"); }
  return <div className={`input-drop-zone${dragging ? " is-dragging" : ""}`}
    onDragEnter={(event) => { if (files(event)) { event.preventDefault(); depth.current++; setDragging(true); } }}
    onDragOver={(event) => { if (files(event)) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
    onDragLeave={(event) => { if (files(event) && --depth.current <= 0) { depth.current = 0; setDragging(false); } }}
    onDrop={(event) => {
      if (!files(event)) return;
      event.preventDefault(); event.stopPropagation(); depth.current = 0; setDragging(false);
      const paths = Array.from(event.dataTransfer.files).map((file) => window.eidosRuntime.inputPathForFile(file)).filter(Boolean);
      if (paths.length) void context?.paths(paths);
    }}>
    {children}
    {dragging && <div className="input-drop-overlay">{t("添加到当前草稿；文件不会自动发送")}</div>}
  </div>;
}

export function getReferenceButtonTitle(reference: InputReference): string {
  switch (reference.kind) {
    case "history":
      return t("跳转到该对话");
    case "file":
    case "directory":
      return t("{{revealFileLabel}}：{{source}}", { revealFileLabel: t(revealFileLabel), source: reference.source });
    case "skill":
      return t("查看技能详情：{{label}}", { label: reference.label });
    case "agent":
      return t("查看智能体详情：{{label}}", { label: reference.label });
    case "mcp":
      return t("查看 MCP 详情：{{label}}", { label: reference.label });
    case "plugin":
      return t("查看插件详情：{{label}}", { label: reference.label });
    case "excerpt":
      return t("查看引用文本：{{label}}", { label: reference.label });
    case "text":
      return t("查看粘贴文本：{{label}}", { label: reference.label });
    default:
      return reference.source;
  }
}

export function useReferenceActivation() {
  const context = useInputContext();
  const [preview, setPreview] = useState<InputPreview>();
  const [mcpServer, setMcpServer] = useState<McpServerRecord | null>(null);
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const activateReference = useCallback(async (reference: InputReference) => {
    if (reference.kind === "history") {
      context?.navigateToSession?.(reference.source);
      return;
    }
    if (reference.kind === "file" || reference.kind === "directory") {
      try {
        await window.eidosRuntime.showItemInFolder(reference.source);
      } catch (cause) {
        setError(userFacingError(cause));
      }
      return;
    }
    const token = ++request.current;
    setError(undefined);
    if (
      reference.kind === "mcp"
      && typeof window.eidosRuntime?.listMcpServers === "function"
    ) {
      try {
        const result = await window.eidosRuntime.listMcpServers();
        if (token !== request.current) return;
        const matched = result.servers.find(
          (server) => server.serverId === reference.source || server.serverId === reference.label,
        );
        if (matched) {
          setMcpServer(matched);
          return;
        }
      } catch {
        // Fall back to snapshot preview below
      }
    }
    void window.eidosRuntime.readInput(reference.id).then((value) => {
      if (token === request.current) setPreview(value);
    }, (cause) => {
      if (token === request.current) setError(userFacingError(cause));
    });
  }, [context]);

  const dialogs = (
    <>
      {mcpServer && (
        <McpDetailDialog
          server={mcpServer}
          icon={<ServerIcon />}
          onClose={() => setMcpServer(null)}
        />
      )}
      {preview && (
        preview.reference.kind === "image" ? (
          <ImageLightboxModal
            preview={preview}
            onClose={() => setPreview(undefined)}
          />
        ) : preview.reference.kind === "agent" ? (
          <AgentDefinitionDialog preview={preview} onClose={() => setPreview(undefined)} />
        ) : preview.reference.kind === "skill" ? (
          <SkillDetailDialog
            skill={{
              qualifiedId: preview.reference.source,
              name: preview.reference.label,
              description: preview.text,
              sourceKind: "user",
              enabled: true,
              available: true,
              schemaVersion: 1,
              pluginId: "",
              pluginVersion: "",
              pluginHash: "",
              contentHash: preview.reference.sha256 || "",
            }}
            readOnly
            scope={skillListScope(context?.sessionId, context?.projectId)}
            onClose={() => setPreview(undefined)}
          />
        ) : (
          <ReferenceTextPreviewDialog
            preview={preview}
            onClose={() => setPreview(undefined)}
          />
        )
      )}
    </>
  );

  return { activateReference, error, clearError: () => setError(undefined), dialogs };
}

export function InlineReferenceProse({
  content,
  references,
  variant = "bubble",
}: {
  content: string;
  references: readonly InputReference[];
  variant?: "composer" | "bubble";
}) {
  const { activateReference, error, clearError, dialogs } = useReferenceActivation();
  const inlineRefs = references.filter(isInlineReference);
  const segments = parseInlineSegments(content, inlineRefs);
  if (segments.length === 0) return null;

  return (
    <>
      <p className="eidos-chat-prose eidos-inline-reference-prose">
        {segments.map((segment, index) => {
          if (segment.type === "text") {
            return <Fragment key={`text-${index}`}>{segment.text}</Fragment>;
          }
          const reference = segment.reference;
          const cat = getReferenceCategory(reference);
          return (
            <span
              key={`ref-${reference.id}-${index}`}
              data-inline-ref-id={reference.id}
              data-inline-ref-raw={segment.raw}
              data-inline-ref-label={reference.label}
              className={`input-reference input-reference--${variant} input-reference--kind-${reference.kind} input-reference--inline-token`}
            >
              <button
                type="button"
                className="input-reference__btn"
                title={getReferenceButtonTitle(reference)}
                onClick={() => void activateReference(reference)}
              >
                <span
                  className={`input-reference__icon input-reference__icon--${reference.kind} input-reference__icon--cat-${cat}`}
                >
                  {renderReferenceIcon(reference, cat)}
                </span>
                <span className="input-reference__label">{reference.label}</span>
              </button>
            </span>
          );
        })}
      </p>
      {error && (
        <ToastContainer
          toasts={[{
            id: `input-reference-list-error-${error}`,
            message: error,
            type: "error",
            duration: 3500,
          }]}
          onDismiss={() => clearError()}
        />
      )}
      {dialogs}
    </>
  );
}

export function InputReferenceCards({
  references,
  onRemove,
  onReplace,
  variant = "composer",
  placement = "all",
}: {
  references: InputReference[];
  onRemove?: (id: string) => void;
  onReplace?: (oldId: string, nextReference: InputReference) => void;
  variant?: "composer" | "bubble";
  placement?: "all" | "shelf" | "inline";
}) {
  const { activateReference, error, clearError, dialogs } = useReferenceActivation();

  const visibleReferences =
    placement === "shelf"
      ? references.filter(isShelfReference)
      : placement === "inline"
        ? references.filter(isInlineReference)
        : references;

  if (visibleReferences.length === 0) return null;

  const excerptReferences = visibleReferences.filter((reference) => reference.kind === "excerpt");
  const otherReferences = visibleReferences.filter((reference) => reference.kind !== "excerpt");

  return (
    <>
      {otherReferences.length > 0 && (
      <div
        className={`input-reference-list input-reference-list--${variant} input-reference-list--${placement}`}
        data-variant={variant}
        data-placement={placement}
        aria-label={placement === "inline" ? t("内联输入引用") : t("输入引用")}
      >
        {otherReferences.map((reference) => {
          const cat = getReferenceCategory(reference);
          const shelf = isShelfReference(reference);
          const zoneClass = shelf ? "input-reference--shelf-card" : "input-reference--inline-token";
          return (
            <div
              className={`input-reference input-reference--${variant} input-reference--kind-${reference.kind} ${zoneClass}`}
              key={reference.id}
              {...(shelf ? { "data-shelf-ref-id": reference.id } : {})}
            >
              <button
                type="button"
                className="input-reference__btn"
                title={getReferenceButtonTitle(reference)}
                onKeyDown={(event) => {
                  if (
                    !shelf
                    && onRemove
                    && (event.key === "Backspace" || event.key === "Delete")
                  ) {
                    event.preventDefault();
                    onRemove(reference.id);
                  }
                }}
                onClick={() => void activateReference(reference)}
              >
                {reference.kind === "image" ? (
                  <>
                    <span
                      className={`input-reference__icon input-reference__icon--${reference.kind} input-reference__icon--cat-${cat}`}
                    >
                      {renderReferenceIcon(reference, cat)}
                    </span>
                    <span className="input-reference__label sr-only">{reference.label}</span>
                  </>
                ) : reference.kind === "file" || reference.kind === "excerpt" || reference.kind === "text" ? (
                  <>
                    <InputTextSnippet
                      id={reference.id}
                      status={reference.status}
                      category={cat}
                      label={reference.label}
                    />
                    <span className="input-reference__card-footer">
                      <span
                        className={`input-reference__icon input-reference__icon--${reference.kind} input-reference__icon--cat-${cat}`}
                      >
                        {renderReferenceIcon(reference, cat)}
                      </span>
                      <span className="input-reference__label">{reference.label}</span>
                    </span>
                  </>
                ) : reference.kind === "directory" ? (
                  <>
                    <span
                      className={`input-reference__icon input-reference__icon--${reference.kind} input-reference__icon--cat-${cat}`}
                    >
                      {renderReferenceIcon(reference, cat)}
                    </span>
                    <span className="input-reference__dir-meta">
                      <span className="input-reference__label">{reference.label}</span>
                      <span className="input-reference__sublabel">{t("文件夹")}</span>
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className={`input-reference__icon input-reference__icon--${reference.kind} input-reference__icon--cat-${cat}`}
                    >
                      {renderReferenceIcon(reference, cat)}
                    </span>
                    <span className="input-reference__label">{reference.label}</span>
                  </>
                )}
              </button>
              {onRemove && shelf && (
                <button
                  type="button"
                  className="input-reference-remove"
                  aria-label={t("移除 {{label}}", { label: reference.label })}
                  title={t("移除 {{label}}", { label: reference.label })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemove(reference.id);
                  }}
                >
                  <CloseIcon />
                </button>
              )}
            </div>
          );
        })}
      </div>
      )}
      {excerptReferences.length > 0 && (
        variant === "bubble" ? (
          <SentExcerptCards references={excerptReferences} />
        ) : (
          <ExcerptReferenceStrip
            references={excerptReferences}
            onRemove={onRemove}
            onReplace={onReplace}
          />
        )
      )}
      {error && (
        <ToastContainer
          toasts={[{
            id: `input-reference-list-error-${error}`,
            message: error,
            type: "error",
            duration: 3500,
          }]}
          onDismiss={() => clearError()}
        />
      )}
      {dialogs}
    </>
  );
}

function ReferenceTextPreviewDialog({
  preview,
  onClose,
}: {
  preview: InputPreview;
  onClose(): void;
}) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const trigger = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  const kindLabel =
    preview.reference.kind === "mcp"
      ? "MCP"
      : preview.reference.kind === "plugin"
        ? t("插件")
        : preview.reference.kind === "excerpt"
          ? t("引用文本")
          : preview.reference.kind === "text"
            ? t("粘贴文本")
            : t("引用详情");
  const closeLabel = t("关闭{{kindLabel}}详情", { kindLabel });
  return createPortal(
    <div className="modal-backdrop skill-detail-backdrop" onClick={onClose}>
      <div
        className="skill-detail-dialog agent-definition-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
          if (event.key === "Tab") {
            event.preventDefault();
            (document.activeElement === closeRef.current ? bodyRef.current : closeRef.current)?.focus();
          }
        }}
      >
        <div className="skill-detail-header">
          <div className="skill-detail-header-left">
            <span className="skill-icon agent-icon" aria-hidden="true">
              {preview.reference.kind === "mcp" ? (
                <ServerIcon />
              ) : preview.reference.kind === "plugin" ? (
                <PuzzleIcon />
              ) : (
                <ExcerptIcon />
              )}
            </span>
            <div className="skill-detail-title-group">
              <h2 id={titleId}>{preview.reference.label}</h2>
              <span className="skill-type-label">{kindLabel}</span>
            </div>
          </div>
          <div className="skill-detail-header-right">
            <div className="skill-detail-actions">
              <button
                ref={closeRef}
                type="button"
                className="skill-detail-close-btn"
                aria-label={closeLabel}
                onClick={onClose}
              >
                ×
              </button>
            </div>
          </div>
        </div>
        <div className="skill-detail-body">
          <pre
            ref={bodyRef}
            tabIndex={0}
            className="agent-definition-content"
            aria-label={t("{{kindLabel}}内容", { kindLabel })}
          >
            {preview.text}
          </pre>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ImageLightboxModal({
  preview,
  onClose,
}: {
  preview: InputPreview;
  onClose(): void;
}) {
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    let created: string | undefined;
    if (typeof window.eidosRuntime?.prepareInputPreview !== "function") return;
    void window.eidosRuntime.prepareInputPreview(preview.reference.id).then((previewUrl) => {
      created = previewUrl;
      if (active) setUrl(previewUrl);
      else if (typeof window.eidosRuntime?.releaseInputPreview === "function") {
        void window.eidosRuntime.releaseInputPreview(previewUrl).catch(() => {});
      }
    }).catch((err) => {
      if (active) setError(err instanceof Error ? err.message : t("无法加载原图预览。"));
    });
    return () => {
      active = false;
      if (created && typeof window.eidosRuntime?.releaseInputPreview === "function") {
        void window.eidosRuntime.releaseInputPreview(created).catch(() => {});
      }
    };
  }, [preview.reference.id]);

  return (
    <ImageLightbox
      images={[{
        name: preview.reference.label,
        url: url || preview.thumbnail || undefined,
        status: error || t("正在读取图片预览…"),
        failed: Boolean(error),
      }]}
      onClose={onClose}
    />
  );
}

function getReferenceCategory(reference: InputReference): string {
  if (reference.kind !== "file") return reference.kind;
  const label = reference.label.toLowerCase();
  const dotIndex = label.lastIndexOf(".");
  if (dotIndex === -1) return "file";
  const ext = label.slice(dotIndex + 1);
  if (ext === "pdf") return "pdf";
  if (ext === "doc" || ext === "docx") return "doc";
  if (["ts", "tsx", "js", "jsx", "py", "rs", "go", "java", "c", "cpp", "h", "hpp", "html", "css", "scss", "json", "yaml", "yml", "sql", "sh", "toml"].includes(ext)) return "code";
  if (["csv", "tsv", "xlsx", "xls", "numbers"].includes(ext)) return "sheet";
  if (["md", "markdown", "txt", "rtf"].includes(ext)) return "text";
  if (["zip", "tar", "gz", "tgz", "7z", "rar"].includes(ext)) return "archive";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image";
  return "file";
}

function renderReferenceIcon(reference: InputReference, cat: string) {
  switch (reference.kind) {
    case "file": {
      if (cat === "code") return <CodeFileIcon />;
      if (cat === "sheet") return <SheetFileIcon />;
      if (cat === "doc" || cat === "text" || cat === "pdf") return <DocFileIcon />;
      return <FileIcon />;
    }
    case "excerpt":
      return <ExcerptIcon />;
    case "text":
      return <DocFileIcon />;
    case "directory":
      return <FolderIcon />;
    case "agent":
      return <AgentIcon />;
    case "skill":
      return <SkillIcon />;
    case "mcp":
      return <ServerIcon />;
    case "plugin":
      return <PuzzleIcon />;
    case "history":
      return <ChatHistoryIcon />;
    case "image":
      return <InputThumbnail id={reference.id} label={reference.label} />;
    default:
      return <FileIcon />;
  }
}

function CodeFileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path d="M3.5 2.5h5.5l3.5 3.5v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="m6 9.5-1.25 1.5L6 12.5m4-3 1.25 1.5L10 12.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DocFileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path d="M3.5 2.5h5.5l3.5 3.5v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 9h5M5.5 11.5h3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function SheetFileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path d="M3.5 2.5h5.5l3.5 3.5v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 9h5M5.5 11.5h5M7.5 7.5v5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ExcerptIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.5 6.5h5M5.5 9.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function ImageIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="5.5" cy="5.5" r="1" fill="currentColor" />
      <path d="m3 12 4-4 2.5 2.5 2-2 2 2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="9" height="9" fill="none" aria-hidden="true">
      <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function InputThumbnail({ id, label }: { id: string; label: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const [source, setSource] = useState<string>();
  useEffect(() => {
    if (typeof window.eidosRuntime?.readInput !== "function") return;
    let active = true;
    const load = () => {
      void window.eidosRuntime.readInput(id).then((value) => {
        if (active && value.thumbnail) setSource(value.thumbnail);
      }, () => {});
    };
    if (typeof IntersectionObserver === "undefined") {
      load();
      return () => { active = false; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    });
    if (root.current) observer.observe(root.current);
    return () => { active = false; observer.disconnect(); };
  }, [id]);
  return <span ref={root} className="input-thumbnail">{source ? <img src={source} alt={label} /> : <ImageIcon />}</span>;
}

function InputTextSnippet({
  id,
  status,
  category,
  label,
}: {
  id: string;
  status: InputReference["status"];
  category: string;
  label: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const [snippet, setSnippet] = useState<string>();
  useEffect(() => {
    if ((status !== "content" && status !== "selection") || typeof window.eidosRuntime?.readInput !== "function") return;
    let active = true;
    const load = () => {
      void window.eidosRuntime.readInput(id).then((value) => {
        if (active && value.text) {
          setSnippet(value.text.slice(0, 320));
        }
      }, () => {});
    };
    if (typeof IntersectionObserver === "undefined") {
      load();
      return () => { active = false; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    });
    if (root.current) observer.observe(root.current);
    return () => { active = false; observer.disconnect(); };
  }, [id, status]);

  const dotIndex = label.lastIndexOf(".");
  const ext = dotIndex > 0 && dotIndex < label.length - 1 ? label.slice(dotIndex + 1).toUpperCase().slice(0, 6) : category.toUpperCase();

  return (
    <span
      ref={root}
      className={`input-reference__mini-preview${snippet ? "" : " input-reference__mini-preview--placeholder"}`}
      aria-hidden="true"
    >
      {snippet ? (
        <span className="input-reference__mini-doc">{snippet}</span>
      ) : status === "location" ? (
        <span className="input-reference__mini-badge">{ext}</span>
      ) : (
        <span className="input-reference__mini-lines">
          <span />
          <span />
          <span />
          <span />
        </span>
      )}
    </span>
  );
}

