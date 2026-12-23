import { isLongPastedText, type InputReference, type InputPrepareRequest } from "../../../shared/input-context.js";
import { canonicalizeInlineText } from "../../../shared/inline-references.js";
import { InputReferenceCards, isInlineReference, isShelfReference, useInputContext, useReferenceActivation } from "./InputContext.js";
import { InlineRichEditor, getInlineEditorOffsetFromPoint } from "./InlineRichEditor.js";
import { InputPicker, type InputPickerMode, LightbulbIcon, TargetGoalIcon, TeamIcon } from "./InputPicker.js";
import { forwardRef, useCallback, useState, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, type DragEvent } from "react";
import {
  EIDOS_SESSION_DRAG_MIME,
  canDropSessionInto,
  clearActiveSessionDrag,
  hasSessionDragType,
  parseSessionDragPayload,
  useActiveSessionDrag,
} from "../session-drag.js";
import {
  consumeRecentShiftPaste,
  markShiftPasteIfMatching,
  readQueryFromClipboardEvent,
} from "../query-clipboard.js";
import type { ApprovalMode, ContextUsage, ModelId, ModelReasoningSelection, Run, Session } from "../contracts.js";
import type { ComposerMode } from "../session-state.js";
import { ApprovalModeSelector } from "./ApprovalModeSelector.js";
import { Button } from "./Button.js";
import { ContextIndicator, type ContextIndicatorHandle } from "./ContextIndicator.js";
import type { RemoteConnectionTarget } from "../../../shared/remote-connections.js";
import type { ContextDetails } from "../../../shared/context-management.js";
import { ToastContainer } from "./ToastContainer.js";
import { ModelSelector } from "./ModelSelector.js";
import { Tooltip } from "./Tooltip.js";
import { AgentEditorDialog } from "./settings/AgentEditorDialog.js";
import { RefreshIcon } from "./settings/ChannelIcons.js";
import { DropdownMenu } from "./DropdownMenu.js";
import { MoreHorizontalIcon } from "./MenuIcons.js";
import { LocalIcon, WorktreeIcon } from "./ExecutionModeIcons.js";
import { Select } from "./Select.js";
import type { DraftGitView } from "../app/useDraftGit.js";
import { pathBasename } from "../platform.js";
import { t } from "../../../shared/i18n/index.js";

export type ComposerWorkMode = "execute" | "plan" | "goal" | "team";

export interface ComposerProps {
  composerMode: ComposerMode;
  activeRun: Run | undefined;
  input: string;
  references?: InputReference[];
  onRemoveReference?: (id: string) => void;
  onReplaceReference?: (oldId: string, nextReference: InputReference) => void;
  draftReady?: boolean;
  modelList: import("../contracts.js").ModelListResult | undefined;
  selectedModelId: ModelId | undefined;
  reasoningSelection?: ModelReasoningSelection | undefined;
  workMode?: ComposerWorkMode;
  onWorkModeChange?: (mode: ComposerWorkMode) => void;
  /** False while this Session already has a team or a pending roster. */
  teamAvailable?: boolean;
  approvalMode?: ApprovalMode | undefined;
  onApprovalModeChange?: ((mode: ApprovalMode) => void) | undefined;
  contextUsage: ContextUsage | undefined;
  contextRunId?: string | undefined;
  contextDetails?: ContextDetails | undefined;
  modelConfigured: boolean;
  modelLoading: boolean;
  isSubmitting: boolean;
  submitKind: "start" | undefined;
  cancelingRunId: string | undefined;
  onInputChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onModelChange: (id: ModelId) => void;
  onReasoningSelectionChange?: (selection: ModelReasoningSelection | undefined) => void;
  onOpenModelSettings: () => void;
  showContextIndicator?: boolean;
  showSessionContext?: boolean;
  project?: Session["project"] | null;
  projectless?: boolean;
  remoteConnection?: RemoteConnectionTarget | undefined;
  draftRemote?: {
    connections: readonly RemoteConnectionTarget[];
    selected: RemoteConnectionTarget | undefined;
    onChange: (id: string) => void;
    onSettings: () => void;
  } | undefined;
  executionMode?: "local" | "worktree" | undefined;
  branch?: string | null | undefined;
  branches?: string[] | undefined;
  onBranchChange?: ((branch: string) => void) | undefined;
  branchChanging?: boolean;
  draftGit?: DraftGitView | undefined;
  personal?: boolean | undefined;
  placeholder?: string | undefined;
  onSelectProject?: (() => void) | undefined;
  onLeaveProject?: (() => void) | undefined;
  onExecutionModeChange?: ((mode: "local" | "worktree") => void) | undefined;
  onCompactContext?: (() => void) | undefined;
  onForkSession?: (() => void) | undefined;
  onOpenReview?: (() => void) | undefined;
}

export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer({
  composerMode,
  activeRun,
  input,
  references = [],
  onRemoveReference,
  onReplaceReference,
  draftReady = true,
  modelList,
  selectedModelId,
  reasoningSelection,
  workMode = "execute",
  onWorkModeChange,
  teamAvailable = true,
  approvalMode = "manual",
  onApprovalModeChange,
  contextUsage,
  contextRunId,
  contextDetails,
  modelConfigured,
  modelLoading,
  isSubmitting,
  submitKind,
  cancelingRunId,
  onInputChange,
  onSubmit,
  onCancel,
  onModelChange,
  onReasoningSelectionChange,
  onOpenModelSettings,
  showContextIndicator = true,
  showSessionContext = true,
  project,
  projectless = false,
  remoteConnection,
  draftRemote,
  executionMode,
  branch,
  branches,
  onBranchChange,
  branchChanging = false,
  draftGit,
  personal = false,
  placeholder: customPlaceholder,
  onSelectProject,
  onLeaveProject,
  onExecutionModeChange,
  onCompactContext,
  onForkSession,
  onOpenReview,
}, forwardedRef) {
  const context = useInputContext();
  const {
    activateReference: activateInlineReference,
    error: inlineActivationError,
    clearError: clearInlineActivationError,
    dialogs: inlineActivationDialogs,
  } = useReferenceActivation();
  const [picker, setPicker] = useState<{
    mode: InputPickerMode;
    query: string;
    start?: number;
    end?: number;
    insertRange?: { start: number; end: number };
  }>();
  const [agentCreator, setAgentCreator] = useState<{
    owner: string;
    add(request: InputPrepareRequest, range?: { start: number; end: number }): Promise<void>;
    insertRange?: { start: number; end: number };
  }>();
  const [list, setList] = useState<{ id: string; active: string | undefined }>();
  const [pendingCaretOffset, setPendingCaretOffset] = useState<number | null>(null);
  const contextIndicatorRef = useRef<ContextIndicatorHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const richEditorRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const selectionRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const userSelectedRef = useRef(false);
  const activeSessionDrag = useActiveSessionDrag();
  const [sessionDropActive, setSessionDropActive] = useState(false);
  const sessionDragDepthRef = useRef(0);

  const shelfReferences = references.filter(isShelfReference);
  const inlineReferences = references.filter(isInlineReference);
  const hasInlineReferences = inlineReferences.length > 0;
  const activeCanonicalInput = hasInlineReferences
    ? canonicalizeInlineText(input, inlineReferences)
    : input;

  const focusActiveEditor = useCallback(() => {
    (richEditorRef.current ?? textareaRef.current)?.focus();
  }, []);

  const getEffectiveSelectionRange = useCallback((): { start: number; end: number } => {
    if (!hasInlineReferences && textareaRef.current && document.activeElement === textareaRef.current) {
      return {
        start: textareaRef.current.selectionStart,
        end: textareaRef.current.selectionEnd,
      };
    }
    if (userSelectedRef.current) {
      const clampedStart = Math.max(0, Math.min(activeCanonicalInput.length, selectionRangeRef.current.start));
      const clampedEnd = Math.max(clampedStart, Math.min(activeCanonicalInput.length, selectionRangeRef.current.end));
      return { start: clampedStart, end: clampedEnd };
    }
    return { start: activeCanonicalInput.length, end: activeCanonicalInput.length };
  }, [activeCanonicalInput.length, hasInlineReferences]);

  const pickerList = useCallback((id: string, active: string | undefined) => setList((previous) => previous?.id === id && previous.active === active ? previous : { id, active }), []);
  const closePicker = useCallback(() => { setPicker(undefined); focusActiveEditor(); }, [focusActiveEditor]);

  useEffect(() => {
    setPicker(undefined);
    setAgentCreator(undefined);
    setPendingCaretOffset(null);
    selectionRangeRef.current = { start: 0, end: 0 };
    userSelectedRef.current = false;
  }, [context?.sessionId]);

  useEffect(() => context?.registerEditor?.({
    getSelectionRange: () => getEffectiveSelectionRange(),
    onInsertedCaret: (offset) => {
      userSelectedRef.current = true;
      selectionRangeRef.current = { start: offset, end: offset };
      setPendingCaretOffset(offset);
    },
  }), [context, getEffectiveSelectionRange]);

  function updateMention(value: string, position: number) {
    const prefix = value.slice(0, position);
    const slashMatch = /(?:^|\s|\(ref:[A-Za-z0-9_-]{1,64}\))(\/)([^\s[\]]*)$/.exec(prefix);
    const match =
      slashMatch
      ?? /(?:^|\s|\(ref:[A-Za-z0-9_-]{1,64}\)|[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF])([@$])([^\s[\]]*)$/.exec(prefix);
    if (!match) { setPicker(undefined); return; }
    const symbol = match[1]!;
    const query = match[2]!;
    const start = position - query.length - 1;
    setPicker({
      mode: symbol === "$" ? "skill" : symbol === "/" ? "commands" : "all",
      query,
      start,
      end: position,
      insertRange: { start, end: start },
    });
  }

  function consumeMention(): { start: number; end: number } | undefined {
    if (picker?.start !== undefined && picker.end !== undefined) {
      const position = picker.start;
      const stripped = activeCanonicalInput.slice(0, position) + activeCanonicalInput.slice(picker.end);
      userSelectedRef.current = true;
      selectionRangeRef.current = { start: position, end: position };
      onInputChange(stripped);
      setPendingCaretOffset(position);
      setPicker(undefined);
      return { start: position, end: position };
    }
    const fallbackRange = picker?.insertRange ?? getEffectiveSelectionRange();
    closePicker();
    return fallbackRange;
  }

  useImperativeHandle(forwardedRef, () => (richEditorRef.current ?? textareaRef.current) as HTMLTextAreaElement);

  const [showBusyHint, setShowBusyHint] = useState(false);
  useEffect(() => {
    if (!context?.busy) {
      setShowBusyHint(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowBusyHint(true);
    }, 250);
    return () => clearTimeout(timer);
  }, [context?.busy]);

  const isReadOnly = composerMode === "read_only";
  const isIdle = composerMode === "idle";
  const canCancel = (composerMode === "running" || composerMode === "starting")
    && Boolean(activeRun?.allowedActions?.includes("cancel"));
  const hasDraft = Boolean(input.trim()) || references.length > 0;
  const showCancelButton = canCancel && !hasDraft;
  const inputDisabled = !draftReady || isSubmitting;
  const canReceiveSessionDrop = Boolean(context) && !inputDisabled;
  const isSessionDropReady = Boolean(
    activeSessionDrag
    && canReceiveSessionDrop
    && canDropSessionInto(activeSessionDrag.sessionId, context?.sessionId),
  );

  useEffect(() => {
    if (!activeSessionDrag || !canReceiveSessionDrop) {
      sessionDragDepthRef.current = 0;
      setSessionDropActive(false);
    }
  }, [activeSessionDrag, canReceiveSessionDrop, context?.sessionId]);

  const prevDisabledRef = useRef<boolean>(inputDisabled);

  useEffect(() => {
    let frameHandle: number | undefined;
    // Focus active editor when transition from disabled -> enabled occurs
    if (prevDisabledRef.current && !inputDisabled) {
      frameHandle = requestAnimationFrame(() => {
        focusActiveEditor();
      });
    }
    prevDisabledRef.current = inputDisabled;

    return () => {
      if (frameHandle !== undefined) {
        cancelAnimationFrame(frameHandle);
      }
    };
  }, [inputDisabled, focusActiveEditor]);

  const prevHasInlineRef = useRef<boolean>(hasInlineReferences);

  useLayoutEffect(() => {
    if (prevHasInlineRef.current && !hasInlineReferences && !inputDisabled) {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const pos = Math.max(0, Math.min(el.value.length, selectionRangeRef.current.start));
        el.setSelectionRange(pos, pos);
      }
    }
    prevHasInlineRef.current = hasInlineReferences;
  }, [hasInlineReferences, inputDisabled]);

  useLayoutEffect(() => {
    if (!hasInlineReferences && pendingCaretOffset !== null && !inputDisabled) {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const pos = Math.max(0, Math.min(el.value.length, pendingCaretOffset));
        el.setSelectionRange(pos, pos);
        selectionRangeRef.current = { start: pos, end: pos };
      }
      setPendingCaretOffset(null);
    }
  }, [hasInlineReferences, inputDisabled, pendingCaretOffset, input]);

  const handlePasteFiles = useCallback((files: File[]): boolean => {
    if (!files.length) return false;
    const paths = files.map((file) => window.eidosRuntime.inputPathForFile(file)).filter(Boolean);
    if (paths.length) {
      void context?.pastePaths(paths);
      return true;
    }
    if (files.some((file) => file.type.startsWith("image/"))) {
      void context?.paste();
      return true;
    }
    return false;
  }, [context]);

  const handlePasteText = useCallback((text: string): boolean => {
    if (!context || !isLongPastedText(text)) return false;
    setPicker(undefined);
    void context.pasteText(text);
    return true;
  }, [context]);

  const placeholder = modelLoading
    ? t("正在加载模型配置…")
    : isReadOnly
      ? t("暂无法执行，可继续编辑草稿")
      : modelConfigured
        ? workMode === "plan"
          ? t("先把想法变成计划")
          : workMode === "goal"
          ? t("输入目标，Eidos 会持续推进直到完成")
          : workMode === "team"
          ? t("描述任务，Eidos 会先提议团队成员与分工")
          : customPlaceholder ?? (personal ? t("有什么想让我帮你做的？") : t("想做什么，从这里开始"))
        : t("请先在设置中添加模型");

  const statusLabel = modelLoading
    ? t("正在加载模型…")
    : composerMode === "running" || composerMode === "starting"
        ? statusText(activeRun?.status ?? "queued")
        : composerMode === "waiting_approval"
            ? t("等待批准")
            : composerMode === "finalizing"
              ? t("正在收尾")
              : selectedModelId ?? t("无可用模型");

  const buttonLabel = modelLoading
    ? t("加载中…")
    : submitKind === "start" || composerMode === "starting"
        ? t("启动中…")
        : activeRun ? t("排队") : t("开始");

  const unsupportedImage = references.some((reference) => reference.kind === "image") && !modelList?.models.find((model) => model.id === selectedModelId)?.supportsImages;

  const isSubmitDisabled =
    !draftReady
    || unsupportedImage
    || Boolean(context?.busy)
    || modelLoading
    || isSubmitting
    || composerMode === "starting"
    || composerMode === "read_only"
    || !modelConfigured
    || !selectedModelId
    || (executionMode === "worktree" && Boolean(draftGit?.context && !draftGit.context.head))
    || (!input.trim() && references.length === 0);

  const hasProjectContext = Boolean(remoteConnection || (showSessionContext && (project !== undefined || projectless)));
  const draftConnection = draftRemote?.selected;
  const selectedRemoteIsMissing = draftConnection
    && !draftRemote.connections.some((target) => target.id === draftConnection.id);
  const selectedModel = modelList?.models.find((model) => model.id === selectedModelId);
  const modelReasoning = selectedModel?.reasoning ?? undefined;
  const selectedReasoning = reasoningSelection ?? modelReasoning?.defaultSelection ?? undefined;
  const projectName = project?.name?.trim() || (project ? basename(project.workspaceRoot) : undefined);
  const gitAvailable = draftGit?.context?.gitAvailable ?? project?.gitAvailable;

  const isAcceptingSessionDragEvent = (event: DragEvent<HTMLFormElement>): boolean => {
    if (!canReceiveSessionDrop) return false;
    if (!activeSessionDrag) return true;
    return canDropSessionInto(activeSessionDrag.sessionId, context?.sessionId);
  };

  const handleSessionDragEnter = (event: DragEvent<HTMLFormElement>) => {
    if (!hasSessionDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isAcceptingSessionDragEvent(event)) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      sessionDragDepthRef.current = 0;
      setSessionDropActive(false);
      return;
    }
    sessionDragDepthRef.current += 1;
    setSessionDropActive(true);
  };

  const handleSessionDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!hasSessionDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!isAcceptingSessionDragEvent(event)) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      setSessionDropActive(false);
      return;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    setSessionDropActive(true);
  };

  const handleSessionDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!hasSessionDragType(event.dataTransfer)) return;
    event.stopPropagation();
    sessionDragDepthRef.current = Math.max(0, sessionDragDepthRef.current - 1);
    if (sessionDragDepthRef.current === 0) {
      setSessionDropActive(false);
    }
  };

  const handleSessionDrop = (event: DragEvent<HTMLFormElement>) => {
    if (!hasSessionDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    sessionDragDepthRef.current = 0;
    setSessionDropActive(false);
    const rawPayload = event.dataTransfer?.getData(EIDOS_SESSION_DRAG_MIME) ?? "";
    const payload = parseSessionDragPayload(rawPayload) ?? activeSessionDrag;
    clearActiveSessionDrag();
    if (!payload || !canReceiveSessionDrop || !context || !canDropSessionInto(payload.sessionId, context.sessionId)) {
      return;
    }
    setPicker(undefined);
    let dropRange = getEffectiveSelectionRange();
    if (hasInlineReferences && richEditorRef.current) {
      const offset = getInlineEditorOffsetFromPoint(richEditorRef.current, event.clientX, event.clientY);
      if (offset !== undefined) {
        dropRange = { start: offset, end: offset };
      }
    }
    void context.add({ kind: "history", source: payload.sessionId }, dropRange);
  };

  return (
    <form
      className={`composer${isSessionDropReady ? " composer--session-drop-ready" : ""}${sessionDropActive ? " composer--session-drop-active" : ""}`}
      ref={composerRef}
      onDragEnter={handleSessionDragEnter}
      onDragOver={handleSessionDragOver}
      onDragLeave={handleSessionDragLeave}
      onDrop={handleSessionDrop}
      onSubmit={(e) => { e.preventDefault(); if (!isSubmitDisabled) onSubmit(); }}
    >
      {hasProjectContext && (
        <div className="composer-context" aria-label={t("会话上下文")}>
          {remoteConnection ? (
            <span className="composer-context-project" title={`${remoteConnection.username}@${remoteConnection.host} · ${remoteConnection.directory}`}>
              <FolderIcon />
              <span>SSH · {remoteConnection.name}</span>
            </span>
          ) : project ? (
            <>
              <span className="composer-context-project" title={project.workspaceRoot}>
                {onLeaveProject ? (
                  <button
                    type="button"
                    className="composer-context-project-action"
                    aria-label={t("不在项目中工作")}
                    title={t("不在项目中工作")}
                    disabled={isSubmitting}
                    onClick={() => onLeaveProject()}
                  >
                    <FolderIcon />
                    <span className="composer-context-project-close" aria-hidden="true">×</span>
                  </button>
                ) : (
                  <FolderIcon />
                )}
                <span>{projectName}</span>
              </span>
              {gitAvailable && (
                <>
                  <label className="composer-context-mode">
                    {executionMode === "worktree" ? <WorktreeIcon /> : <LocalIcon />}
                    <span className="sr-only">{t("执行方式")}</span>
                    <Select
                      aria-label={t("执行方式")}
                      value={executionMode ?? "local"}
                      disabled={isSubmitting || composerMode !== "idle" || !onExecutionModeChange}
                      onChange={(event) => onExecutionModeChange?.(event.target.value as "local" | "worktree")}
                    >
                      <option value="local">{t("本地")}</option>
                      <option value="worktree" disabled={Boolean(draftGit && !draftGit.context?.head)}>{t("新建本地工作树")}</option>
                    </Select>
                  </label>
                  {draftGit ? (
                    <DraftBranchControl view={draftGit} worktree={executionMode === "worktree"} disabled={isSubmitting || !isIdle} />
                  ) : onBranchChange && branches && branches.length > 0 ? (
                    <label className="composer-context-branch">
                      <BranchIcon />
                      <span className="sr-only">{t("本地分支")}</span>
                      <Select
                        aria-label={t("本地分支")}
                        value={branch ?? ""}
                        disabled={isSubmitting || Boolean(activeRun) || branchChanging || !isIdle}
                        onChange={(event) => onBranchChange(event.target.value)}
                      >
                        {branch === null && <option value="">Detached HEAD</option>}
                        {branches.map((name) => <option key={name} value={name}>{name}</option>)}
                      </Select>
                    </label>
                  ) : (
                    <span className="composer-context-branch" title={branch ?? undefined}>
                      <BranchIcon />
                      <span>{branch ?? t("未选择分支")}</span>
                    </span>
                  )}
                </>
              )}
              {!gitAvailable && draftGit?.error && (
                <DraftBranchControl view={draftGit} worktree={false} disabled={isSubmitting} />
              )}
            </>
          ) : (
            draftConnection ? null : onSelectProject ? (
              <button
                type="button"
                className="composer-context-project composer-context-project--empty"
                onClick={() => onSelectProject()}
                disabled={isSubmitting}
              >
                <FolderIcon />
                <span>{t("选择项目")}</span>
              </button>
            ) : (
              <span className="composer-context-project composer-context-project--empty">
                <FolderIcon />
                <span>{t("无项目")}</span>
              </span>
            )
          )}
          {!project && draftRemote && (
            <label className="composer-context-mode composer-context-mode--ssh" title={draftConnection?.directory}>
              {draftConnection ? <FolderIcon /> : <LocalIcon />}
              <span className="sr-only">{t("会话执行位置")}</span>
              <Select aria-label={t("会话执行位置")} value={draftConnection?.id ?? "local"}
                disabled={isSubmitting}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "settings") draftRemote.onSettings();
                  else draftRemote.onChange(value);
                }}>
                <option value="local">{t("本地")}</option>
                {draftRemote.connections.map((target) => <option key={target.id} value={target.id}>SSH · {target.name}</option>)}
                {selectedRemoteIsMissing && <option value={draftConnection.id} disabled>{t("已移除 · {{name}}", { name: draftConnection.name })}</option>}
                <option value="settings">{t("管理 SSH 连接…")}</option>
              </Select>
            </label>
          )}
        </div>
      )}
      {shelfReferences.length > 0 && (
        <InputReferenceCards
          references={shelfReferences}
          variant="composer"
          placement="shelf"
          {...(onRemoveReference ? { onRemove: onRemoveReference } : {})}
          {...(onReplaceReference ? { onReplace: onReplaceReference } : {})}
        />
      )}
      {unsupportedImage && (
        <ToastContainer
          toasts={[{
            id: "composer-unsupported-image",
            message: t("当前模型不支持图片。请选择支持图片的模型，或移除图片引用。"),
            type: "warning",
            duration: 4000,
          }]}
        />
      )}
      {showBusyHint && <p className="input-reference-hint" role="status">{t("正在准备引用…")}</p>}
      {(context?.error || inlineActivationError) && (
        <ToastContainer
          toasts={[{
            id: `composer-reference-error-${context?.error ?? inlineActivationError}`,
            message: (context?.error ?? inlineActivationError)!,
            type: "error",
            duration: 4000,
          }]}
          onDismiss={() => {
            context?.clearError?.();
            clearInlineActivationError?.();
          }}
        />
      )}
      {context?.notice && (
        <ToastContainer
          toasts={[{
            id: `composer-reference-notice-${context.notice}`,
            message: context.notice,
            type: "warning",
            duration: 4000,
          }]}
          onDismiss={() => context.clearNotice?.()}
        />
      )}
      {picker && <InputPicker mode={picker.mode} query={picker.query} inline={picker.start !== undefined}
        anchor={composerRef}
        commandAvailability={{
          plan: !personal, goal: !personal, team: teamAvailable,
          compact: Boolean(onCompactContext),
          fork: Boolean(onForkSession),
          review: Boolean(onOpenReview),
          status: Boolean(showContextIndicator && contextRunId),
        }}
        onCreateAgent={context ? () => {
          const insertRange = picker.insertRange ?? getEffectiveSelectionRange();
          setAgentCreator({ owner: context.sessionId, add: context.add, insertRange });
          closePicker();
        } : undefined}
        onQuery={(query) => setPicker((previous) => previous ? { ...previous, query } : previous)}
        onListId={pickerList} onClose={closePicker}
        onChoose={(request) => {
          const insertRange = consumeMention();
          void context?.add(request, insertRange);
        }}
        onCommand={(command) => {
          consumeMention();
          if (command === "plan") onWorkModeChange?.("plan");
          else if (command === "goal") onWorkModeChange?.("goal");
          else if (command === "team") { if (teamAvailable) onWorkModeChange?.("team"); }
          else if (command === "compact") onCompactContext?.();
          else if (command === "fork") onForkSession?.();
          else if (command === "review") onOpenReview?.();
          else if (command === "status") contextIndicatorRef.current?.open();
          else if (command === "model") {
            composerRef.current?.querySelector<HTMLButtonElement>(".model-selector > button")?.click();
          } else context?.settings(command);
        }}
        onSelectProject={personal ? onSelectProject : undefined}
        onSelectPlanMode={() => onWorkModeChange?.("plan")}
        onSelectGoalMode={() => onWorkModeChange?.("goal")}
        {...(teamAvailable ? { onSelectTeamMode: () => onWorkModeChange?.("team") } : {})} />}
      {agentCreator && <AgentEditorDialog referenceAfterSave onClose={() => { setAgentCreator(undefined); focusActiveEditor(); }}
        onSaved={(saved) => {
          void agentCreator.add({ kind: "agent", source: saved.definition.name }, agentCreator.insertRange);
          setAgentCreator(undefined); focusActiveEditor();
        }} />}
      <label id="task-input-label" className="sr-only" htmlFor="task-input">{t("告诉 Eidos 要做什么")}</label>
      {hasInlineReferences ? (
        <>
          <InlineRichEditor
            ref={richEditorRef}
            id="task-input"
            value={input}
            inlineReferences={inlineReferences}
            placeholder={placeholder}
            disabled={inputDisabled}
            maxLength={65536}
            role={picker ? "combobox" : "textbox"}
            ariaLabelledBy="task-input-label"
            ariaExpanded={Boolean(picker)}
            ariaControls={picker ? list?.id : undefined}
            ariaActiveDescendant={picker ? list?.active : undefined}
            pendingCaretOffset={pendingCaretOffset}
            onPendingCaretConsumed={() => setPendingCaretOffset(null)}
            onSelectionChange={(range) => {
              userSelectedRef.current = true;
              selectionRangeRef.current = range;
            }}
            onChange={(nextValue, caretOffset) => {
              userSelectedRef.current = true;
              selectionRangeRef.current = { start: caretOffset, end: caretOffset };
              onInputChange(nextValue);
              updateMention(nextValue, caretOffset);
            }}
            onRemoveReference={onRemoveReference}
            onActivateReference={(reference) => void activateInlineReference(reference)}
            onSubmit={() => {
              if (!isSubmitDisabled) onSubmit();
            }}
            onPasteFiles={handlePasteFiles}
            onPasteText={handlePasteText}
            onPasteQuery={context?.pasteQuery ? (payload, range) => {
              setPicker(undefined);
              void context.pasteQuery!(payload, range);
              return true;
            } : undefined}
          />
          {inlineActivationDialogs}
        </>
      ) : (
        <textarea
          ref={textareaRef}
          id="task-input"
          className="field-bare"
          rows={1}
          maxLength={65536}
          role={picker ? "combobox" : undefined}
          aria-autocomplete="list"
          aria-expanded={Boolean(picker)}
          aria-controls={picker ? list?.id : undefined}
          aria-activedescendant={picker ? list?.active : undefined}
          placeholder={placeholder}
          value={input}
          disabled={inputDisabled}
          onSelect={(event) => {
            userSelectedRef.current = true;
            selectionRangeRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
          }}
          onChange={(e) => {
            userSelectedRef.current = true;
            selectionRangeRef.current = {
              start: e.target.selectionStart,
              end: e.target.selectionEnd,
            };
            onInputChange(e.target.value);
            if (!(e.nativeEvent as InputEvent).isComposing) updateMention(e.target.value, e.target.selectionStart);
          }}
          onCompositionEnd={(event) => {
            userSelectedRef.current = true;
            selectionRangeRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            updateMention(event.currentTarget.value, event.currentTarget.selectionStart);
          }}
          onClick={(event) => {
            userSelectedRef.current = true;
            selectionRangeRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            updateMention(event.currentTarget.value, event.currentTarget.selectionStart);
          }}
          onKeyUp={(event) => {
            userSelectedRef.current = true;
            selectionRangeRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData?.files ?? []);
            if (handlePasteFiles(files)) {
              event.preventDefault();
              return;
            }
            const preferPlainText = consumeRecentShiftPaste();
            const queryPayload = readQueryFromClipboardEvent(event, { preferPlainText });
            if (queryPayload && context?.pasteQuery) {
              event.preventDefault();
              setPicker(undefined);
              void context.pasteQuery(queryPayload, {
                start: event.currentTarget.selectionStart,
                end: event.currentTarget.selectionEnd,
              });
              return;
            }
            if (!preferPlainText && handlePasteText(event.clipboardData?.getData("text/plain") ?? "")) {
              event.preventDefault();
            }
          }}
          onKeyDown={(e) => {
            markShiftPasteIfMatching(e);
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!isSubmitDisabled) onSubmit();
            }
          }}
        />
      )}
      <div className="composer-actions">
        <div className="composer-meta">
          <Tooltip content={t("添加文件、扩展或历史对话")}>
            <button type="button" className="composer-add" aria-label={t("添加引用")} aria-expanded={Boolean(picker)}
              disabled={!draftReady || isSubmitting || !context}
              onClick={() => {
                const insertRange = getEffectiveSelectionRange();
                setPicker((previous) => previous ? undefined : { mode: "all", query: "", insertRange });
              }}>{t("＋")}</button>
          </Tooltip>
          {onApprovalModeChange && (
            <ApprovalModeSelector
              key={remoteConnection?.id ?? draftConnection?.id ?? "local"}
              remoteTarget={remoteConnection ?? draftConnection}
              mode={approvalMode}
              disabled={isSubmitting}
              onChange={onApprovalModeChange}
            />
          )}
          {workMode === "plan" && (
            <Tooltip content={t("退出 Plan 模式")}>
              <button
                type="button"
                className="composer-plan-badge"
                disabled={isSubmitting}
                onClick={() => onWorkModeChange?.("execute")}
                aria-label={t("退出 Plan 模式")}
              >
                <span className="composer-plan-badge__icon" aria-hidden="true">
                  <LightbulbIcon className="composer-plan-badge__bulb" />
                  <CloseIcon className="composer-plan-badge__close" />
                </span>
                <span className="composer-plan-badge__text">{t("Plan 模式")}</span>
              </button>
            </Tooltip>
          )}
          {workMode === "goal" && (
            <Tooltip content={t("退出目标模式")}>
              <button type="button" className="composer-plan-badge" disabled={isSubmitting}
                onClick={() => onWorkModeChange?.("execute")} aria-label={t("退出目标模式")}>
                <span className="composer-plan-badge__icon" aria-hidden="true">
                  <TargetGoalIcon className="composer-plan-badge__bulb" />
                  <CloseIcon className="composer-plan-badge__close" />
                </span>
                <span className="composer-plan-badge__text">{t("目标模式")}</span>
              </button>
            </Tooltip>
          )}
          {workMode === "team" && (
            <Tooltip content={t("退出团队模式")}>
              <button type="button" className="composer-plan-badge" disabled={isSubmitting}
                onClick={() => onWorkModeChange?.("execute")} aria-label={t("退出团队模式")}>
                <span className="composer-plan-badge__icon" aria-hidden="true">
                  <TeamIcon className="composer-plan-badge__bulb" />
                  <CloseIcon className="composer-plan-badge__close" />
                </span>
                <span className="composer-plan-badge__text">{t("团队模式")}</span>
              </button>
            </Tooltip>
          )}
          {!isIdle && <span>{statusLabel}</span>}
          {!modelConfigured && (
            <Button type="button" variant="ghost" size="small" onClick={onOpenModelSettings}>
              {t("前往模型设置")}
            </Button>
          )}
        </div>

        <div className="composer-options">
          {showContextIndicator && <ContextIndicator key={contextRunId} ref={contextIndicatorRef} usage={contextUsage} details={contextDetails} runId={contextRunId} />}
          {modelList && modelList.models.length > 0 && (
            <ModelSelector
              models={modelList.models}
              selectedModelId={selectedModelId}
              selection={selectedReasoning}
              disabled={modelLoading || isSubmitting}
              showChevron={false}
              onModelChange={onModelChange}
              onChange={(selection) => onReasoningSelectionChange?.(selection)}
            />
          )}

          {showCancelButton ? (
            <Tooltip content={cancelingRunId ? t("取消中…") : t("取消 Run")}>
              <Button
                type="button"
                variant="primary"
                size="medium"
                className="composer-submit-btn composer-cancel-btn"
                disabled={Boolean(cancelingRunId)}
                loading={Boolean(cancelingRunId)}
                onClick={onCancel}
                aria-label={cancelingRunId ? t("取消中…") : t("取消 Run")}
                icon={!cancelingRunId ? <StopSquareIcon /> : undefined}
              >
                <span className="sr-only">{cancelingRunId ? t("取消中…") : t("取消 Run")}</span>
              </Button>
            </Tooltip>
          ) : (
            <Tooltip content={buttonLabel}>
              <Button
                type="submit"
                variant="primary"
                size="medium"
                className={`composer-submit-btn${!hasDraft ? " composer-submit-btn--empty" : ""}`}
                disabled={isSubmitDisabled}
                loading={isSubmitting || composerMode === "starting"}
                aria-label={buttonLabel}
                icon={
                  !isSubmitting && composerMode !== "starting" ? (
                    <UpArrowIcon />
                  ) : undefined
                }
              >
                <span className="sr-only">{buttonLabel}</span>
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
    </form>
  );
});

function basename(path: string): string {
  return pathBasename(path);
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true">
      <path d="M2.5 5C2.5 3.9 3.4 3 4.5 3h3.1c.5 0 1 .2 1.3.6L10 5h5.5C16.9 5 18 6.1 18 7.5v7C18 15.9 16.9 17 15.5 17h-11C3.1 17 2 15.9 2 14.5v-9c0-.3.2-.5.5-.5Z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

type BranchBlocker = NonNullable<NonNullable<DraftGitView["context"]>["switchBlockedReason"]>;

interface BranchStatus {
  title: string;
  details: string[];
  retry?: boolean;
}

const BRANCH_BLOCKED_STATUS: Record<BranchBlocker, { title: string; detail: string }> = {
  dirty: { get title() { return t("有未提交改动 · 本地切换不可用"); }, get detail() { return t("请先提交改动或使用 Git stash，再切换本地分支。"); } },
  busy: { get title() { return t("目录正在使用 · 本地切换不可用"); }, get detail() { return t("这个目录还有排队或运行中的任务。"); } },
  operation: { get title() { return t("Git 操作未完成 · 本地切换不可用"); }, get detail() { return t("请先完成当前 Git 操作。"); } },
  unborn: { get title() { return t("尚无提交"); }, get detail() { return t("首次提交后可以新建工作树。"); } },
};

function draftBranchStatus(blocker: BranchBlocker | undefined, dirty: boolean, selectedMissing: boolean): BranchStatus | undefined {
  if (selectedMissing) return { title: t("所选分支已不存在"), details: [t("请选择其他分支，或刷新 Git 状态。")] };
  if (!blocker) return undefined;
  const { title, detail } = BRANCH_BLOCKED_STATUS[blocker];
  return { title, details: blocker !== "dirty" && dirty ? [detail, t("工作区另有未提交改动。")] : [detail] };
}

/** Git status for the branch trigger, shown in a hover card rather than inline in the composer. */
function BranchStatusCard({ status, onRefresh, disabled }: { status: BranchStatus; onRefresh: () => void; disabled: boolean }) {
  return (
    <span className="composer-git-card">
      <span className="composer-git-card__title">{status.title}</span>
      <button type="button" className="composer-git-card__action" aria-label={status.retry ? t("重新读取 Git 状态") : t("刷新 Git 状态")}
        onClick={onRefresh} disabled={disabled}>
        <RefreshIcon size={12} />
        {status.retry ? t("重试") : t("刷新")}
      </button>
      {status.details.map((detail) => <span key={detail} className="composer-git-card__detail">{detail}</span>)}
    </span>
  );
}

/** Same dot as the sidebar's dirty indicator: tells the user the branch has a status to hover. */
function BranchStatusDot() {
  return <span className="git-dirty-indicator composer-branch-status" aria-hidden="true" />;
}

function DraftBranchControl({ view, worktree, disabled }: { view: DraftGitView; worktree: boolean; disabled: boolean }) {
  const { context, error } = view;
  const statusId = useId();
  if (!context) {
    return error ? (
      <Tooltip interactive className="composer-git-tooltip"
        content={<BranchStatusCard status={{ title: t("无法读取 Git 状态"), details: [error], retry: true }} onRefresh={view.onRefresh} disabled={disabled} />}>
        <span className="composer-context-branch composer-context-branch--muted" tabIndex={0} aria-describedby={statusId}
          onFocus={disabled ? undefined : view.onRefresh}>
          <BranchIcon />
          <span>{t("Git 状态不可用")}</span>
          <BranchStatusDot />
          <span id={statusId} className="sr-only">{error}</span>
        </span>
      </Tooltip>
    ) : (
      <span className="composer-context-branch composer-context-branch--muted" role="status">
        <BranchIcon />
        <span>{t("正在读取 Git…")}</span>
      </span>
    );
  }
  const currentLabel = context.currentBranch ?? t("分离 HEAD");
  const selected = worktree ? view.selectedBase ?? "" : context.currentBranch ?? "";
  const branchLabel = worktree ? t("起点分支") : t("当前分支");
  const selectedMissing = Boolean(selected && !context.branches.includes(selected));
  const blocker = worktree ? undefined : context.switchBlockedReason ?? (context.dirty ? "dirty" : undefined);
  const status = draftBranchStatus(blocker, context.dirty, selectedMissing);
  const selectDisabled = disabled || Boolean(blocker);
  // The worktree base defaults to the current checkout, listed first under its branch name; the
  // current branch is not repeated below it, so an explicit pick of it shows as that first option.
  const displayValue = worktree && selected === context.currentBranch ? "" : selected;
  const otherBranches = worktree ? context.branches.filter((name) => name !== context.currentBranch) : context.branches;
  const hoverContent = status
    ? <BranchStatusCard status={status} onRefresh={view.onRefresh} disabled={disabled} />
    : t("{{branchLabel}}：{{displayValue}}", { branchLabel, displayValue: displayValue || currentLabel });
  const statusText = status ? <span id={statusId} className="sr-only">{[status.title, ...status.details].join(t("。"))}</span> : null;
  return (
    // Branch and its "⋯" wrap to the next line together in a narrow composer.
    <span className="composer-branch-group">
      {context.head && context.branches.length > 0 ? (
        <Tooltip interactive className={status ? "composer-git-tooltip" : ""} content={hoverContent}>
          <label
            className="composer-context-branch composer-context-branch--draft"
            // A disabled select cannot take focus; keep the trigger reachable so keyboard users get the status and a refresh.
            tabIndex={status && selectDisabled ? 0 : undefined}
            onFocus={disabled ? undefined : view.onRefresh}
          >
            <BranchIcon />
            <span className="sr-only">{branchLabel}</span>
            <Select
              aria-label={branchLabel}
              aria-describedby={status ? statusId : undefined}
              value={displayValue}
              disabled={selectDisabled}
              onChange={(event) => view.onSelectBranch(event.target.value)}
            >
              {(worktree || !context.currentBranch) && <option value="">{currentLabel}</option>}
              {selectedMissing && <option value={selected} disabled>{t("{{selected}}（分支已不存在）", { selected })}</option>}
              {otherBranches.map((name) => {
                const occupied = !worktree && name !== context.currentBranch && context.occupiedBranches?.includes(name);
                return <option key={name} value={name} disabled={occupied}>{name}{occupied ? t("（其他工作树使用中）") : ""}</option>;
              })}
            </Select>
            {status && <BranchStatusDot />}
            {statusText}
          </label>
        </Tooltip>
      ) : (
        <Tooltip interactive className={status ? "composer-git-tooltip" : ""} content={status ? hoverContent : undefined}>
          <span className="composer-context-branch" title={status ? undefined : currentLabel}
            tabIndex={status ? 0 : undefined} onFocus={status && !disabled ? view.onRefresh : undefined}>
            <BranchIcon />
            <span>{currentLabel}{!context.head ? t(" · 尚无提交") : ""}</span>
            {status && <BranchStatusDot />}
            {statusText}
          </span>
        </Tooltip>
      )}
      {worktree && view.canCopy && (
        <DropdownMenu
          className="composer-git-more"
          triggerClassName={`composer-git-more__trigger${view.copyChanges ? " is-active" : ""}`}
          triggerAriaLabel={view.copyChanges ? t("更多工作树选项：将复制当前未提交改动") : t("更多工作树选项")}
          title={view.copyChanges ? t("将复制当前未提交改动") : t("更多选项")}
          label={t("工作树选项")}
          trigger={<MoreHorizontalIcon />}
          items={[{
            key: "copy-changes",
            label: t("复制当前未提交改动"),
            checked: view.copyChanges,
            disabled,
            onClick: () => view.onCopyChanges(!view.copyChanges),
          }]}
        />
      )}
    </span>
  );
}

function BranchIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true">
      <circle cx="6" cy="4" r="2" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="6" cy="16" r="2" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="15" cy="5" r="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M6 6v6M8 14c3.7 0 7-1.6 7-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function UpArrowIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path
        d="M8 13.5V2.5M3.5 7L8 2.5L12.5 7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function StopSquareIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="1.8" fill="currentColor" />
    </svg>
  );
}

export function CloseIcon({ className }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true" className={className}>
      <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function statusText(status: Run["status"]): string {
  return ({
    queued: t("已排队"), running: t("正在执行"), waiting_input: t("等待回答"), waiting_agents: t("等待子任务"), waiting_approval: t("等待批准"),
    finalizing: t("正在收尾"), stopped: t("已停止"),
    succeeded: t("已完成"), failed: t("失败"), canceled: t("已取消"), interrupted: t("已中断"),
  } as const)[status];
}
