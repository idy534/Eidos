import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { InputReference } from "../../../shared/input-context.js";
import {
  buildExcerptLabel,
  formatAnchoredExcerptSource,
  parseAnchoredExcerptSource,
  rangesOverlap,
} from "../../../shared/excerpt-annotations.js";
import {
  domRangeToTextOffsets,
  normalizeClientRects,
  textOffsetsToDomRange,
  type RelativeRect,
} from "../excerpt-dom.js";
import { useInputContext } from "./InputContext.js";
import { Button } from "./Button.js";
import {
  CheckmarkIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  PlusIcon,
  TrashIcon,
} from "./MenuIcons.js";
import { ToastContainer } from "./ToastContainer.js";
import { t } from "../../../shared/i18n/index.js";

interface AnchorBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface PositionedOverlay {
  left: number;
  top: number;
  below: boolean;
}

function computeFloatingPosition(
  popoverEl: HTMLElement,
  anchor: AnchorBox,
  bounds: AnchorBox,
  preferredPlacement: "above" | "below",
  align: "center" | "left",
  gap = 8,
): PositionedOverlay {
  const pad = 14;
  const popRect = popoverEl.getBoundingClientRect();
  const popWidth = popRect.width || 360;
  const popHeight = popRect.height || 48;

  const minLeft = bounds.left + pad;
  const maxLeft = Math.max(minLeft, bounds.right - popWidth - pad);
  const rawLeft = align === "left"
    ? anchor.left
    : anchor.left + anchor.width / 2 - popWidth / 2;
  const left = Math.round(Math.max(minLeft, Math.min(rawLeft, maxLeft)));

  const minTop = bounds.top + 8;
  let top: number;
  let below = false;

  if (preferredPlacement === "above") {
    top = anchor.top - popHeight - gap;
    if (top < minTop) {
      top = anchor.bottom + gap;
      below = true;
    }
  } else {
    top = anchor.bottom + gap;
    below = true;
    if (bounds.bottom > 0 && top + popHeight > bounds.bottom - pad) {
      top = Math.max(minTop, anchor.top - popHeight - gap);
      below = false;
    }
  }

  return { left, top: Math.round(top), below };
}

function getWorkspaceBounds(target: HTMLElement | null): AnchorBox {
  const workspace = target?.closest<HTMLElement>(".workspace");
  const rect = workspace?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) {
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }
  const width = window.innerWidth || 1024;
  const height = window.innerHeight || 768;
  return { left: 0, right: width, top: 0, bottom: height, width, height };
}

function getStageZeroRect(): DOMRect {
  return {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

interface AnchoredRenderItem {
  reference: InputReference;
  index: number;
  rects: RelativeRect[];
  badgeLeft: number;
  badgeTop: number;
  comment?: string | undefined;
}

export function AssistantAnnotationOverlay({
  itemId,
  enabled,
  children,
}: {
  itemId: string;
  enabled: boolean;
  children: ReactNode;
}) {
  const inputContext = useInputContext();
  const stageRef = useRef<HTMLDivElement>(null);
  const proseHostRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const badgeRefs = useRef(new Map<string, HTMLButtonElement>());

  const [pendingSelection, setPendingSelection] = useState<{
    startOffset: number;
    endOffset: number;
    text: string;
    anchorRect: AnchorBox;
  } | null>(null);
  const [pillPos, setPillPos] = useState<PositionedOverlay | null>(null);
  const [overlapNotice, setOverlapNotice] = useState<string>();
  const [layoutTick, setLayoutTick] = useState(0);

  const excerptRefs = useMemo(
    () => (inputContext?.currentReferences ?? []).filter((ref) => ref.kind === "excerpt"),
    [inputContext?.currentReferences],
  );

  const itemAnchoredRefs = useMemo(() => {
    const list: Array<{ reference: InputReference; index: number; startOffset: number; endOffset: number }> = [];
    excerptRefs.forEach((reference, idx) => {
      const parsed = parseAnchoredExcerptSource(reference.source);
      if (parsed && parsed.itemId === itemId) {
        list.push({
          reference,
          index: idx + 1,
          startOffset: parsed.startOffset,
          endOffset: parsed.endOffset,
        });
      }
    });
    return list;
  }, [excerptRefs, itemId]);

  const recalledAnchor = useMemo(() => {
    const recalled = inputContext?.recalledReference;
    if (!recalled || recalled.kind !== "excerpt") return undefined;
    const parsed = parseAnchoredExcerptSource(recalled.source);
    return parsed && parsed.itemId === itemId ? parsed : undefined;
  }, [inputContext?.recalledReference, itemId]);

  // Keep layout synced on stage resize and feed scroll
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const bump = () => setLayoutTick((n) => n + 1);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(bump);
      observer.observe(stage);
    }

    const feed = stage.closest(".feed");
    const onScroll = () => {
      setPendingSelection(null);
      bump();
    };
    feed?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", bump);

    return () => {
      observer?.disconnect();
      feed?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", bump);
    };
  }, []);

  // Ensure previews are loaded for anchored references so badge tooltips show comments
  useEffect(() => {
    if (!inputContext) return;
    for (const entry of itemAnchoredRefs) {
      if (!inputContext.excerptPreviews[entry.reference.id]) {
        void inputContext.ensureExcerptPreview(entry.reference.id);
      }
    }
  }, [itemAnchoredRefs, inputContext]);

  const renderedAnnotations = useMemo<AnchoredRenderItem[]>(() => {
    void layoutTick;
    const stage = stageRef.current;
    const proseHost = proseHostRef.current;
    if (!stage || !proseHost || itemAnchoredRefs.length === 0) return [];
    const stageRect = typeof stage.getBoundingClientRect === "function"
      ? stage.getBoundingClientRect()
      : getStageZeroRect();
    const stageWidth = stageRect.width || 640;

    const results: AnchoredRenderItem[] = [];
    for (const entry of itemAnchoredRefs) {
      const range = textOffsetsToDomRange(proseHost, entry.startOffset, entry.endOffset);
      if (!range) continue;
      const rects = normalizeClientRects(range, stageRect);
      if (rects.length === 0) continue;
      const topRight = rects[0]!;
      const badgeLeft = Math.round(Math.min(stageWidth - 24, Math.max(0, topRight.right - 8)));
      const badgeTop = Math.round(topRight.top - 21);
      results.push({
        reference: entry.reference,
        index: entry.index,
        rects,
        badgeLeft,
        badgeTop,
        comment: inputContext?.excerptPreviews[entry.reference.id]?.comment,
      });
    }
    return results;
  }, [itemAnchoredRefs, inputContext?.excerptPreviews, layoutTick]);

  const recalledRects = useMemo<RelativeRect[]>(() => {
    void layoutTick;
    const stage = stageRef.current;
    const proseHost = proseHostRef.current;
    if (!stage || !proseHost || !recalledAnchor) return [];
    const stageRect = typeof stage.getBoundingClientRect === "function"
      ? stage.getBoundingClientRect()
      : getStageZeroRect();
    const range = textOffsetsToDomRange(proseHost, recalledAnchor.startOffset, recalledAnchor.endOffset);
    if (!range) return [];
    return normalizeClientRects(range, stageRect);
  }, [recalledAnchor, layoutTick]);

  // Dismiss floating selection pill on outside click / Escape
  useEffect(() => {
    if (!pendingSelection) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && pillRef.current?.contains(target)) return;
      setPendingSelection(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPendingSelection(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pendingSelection]);

  useLayoutEffect(() => {
    if (!pendingSelection || !pillRef.current) {
      setPillPos(null);
      return;
    }
    const bounds = getWorkspaceBounds(stageRef.current);
    setPillPos(
      computeFloatingPosition(
        pillRef.current,
        pendingSelection.anchorRect,
        bounds,
        "above",
        "center",
        8,
      ),
    );
  }, [pendingSelection]);

  const hitTestAnnotatedReference = useCallback(
    (clientX: number, clientY: number): InputReference | undefined => {
      const stage = stageRef.current;
      if (!stage || renderedAnnotations.length === 0) return undefined;
      const stageRect = stage.getBoundingClientRect();
      const x = clientX - stageRect.left;
      const y = clientY - stageRect.top;
      for (const item of renderedAnnotations) {
        for (const rect of item.rects) {
          if (x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top && y <= rect.bottom) {
            return item.reference;
          }
        }
      }
      return undefined;
    },
    [renderedAnnotations],
  );

  const handleMouseUp = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!enabled || !inputContext || event.button !== 0) return;
      const proseHost = proseHostRef.current;
      if (!proseHost) return;

      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        if (proseHost.contains(range.commonAncestorContainer)) {
          const text = selection.toString();
          if (text.trim()) {
            const { startOffset, endOffset } = domRangeToTextOffsets(proseHost, range);
            if (endOffset > startOffset) {
              const clientRects = typeof range.getClientRects === "function"
                ? Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
                : [];
              const firstRect = clientRects[0] ?? (typeof range.getBoundingClientRect === "function"
                ? range.getBoundingClientRect()
                : getStageZeroRect());
              setPendingSelection({
                startOffset,
                endOffset,
                text,
                anchorRect: {
                  left: firstRect.left,
                  right: firstRect.right,
                  top: firstRect.top,
                  bottom: firstRect.bottom,
                  width: firstRect.width,
                  height: firstRect.height,
                },
              });
              return;
            }
          }
        }
      }

      setPendingSelection(null);
      const hit = hitTestAnnotatedReference(event.clientX, event.clientY);
      if (hit) {
        inputContext.setActiveCommentReferenceId(hit.id);
      }
    },
    [enabled, inputContext, hitTestAnnotatedReference],
  );

  const handleTriggerAnnotate = useCallback(async () => {
    if (!pendingSelection || !inputContext) return;
    const { startOffset, endOffset, text } = pendingSelection;
    const overlaps = itemAnchoredRefs.some((entry) =>
      rangesOverlap(startOffset, endOffset, entry.startOffset, entry.endOffset),
    );
    window.getSelection()?.removeAllRanges();
    setPendingSelection(null);

    if (overlaps) {
      setOverlapNotice(t("选区与已有批注重叠，可直接点击原批注修改。"));
      return;
    }

    await inputContext.addExcerpt(
      {
        kind: "excerpt",
        source: formatAnchoredExcerptSource(inputContext.sessionId, itemId, startOffset, endOffset),
        label: buildExcerptLabel(text),
        text,
      },
      { openComment: true },
    );
  }, [pendingSelection, inputContext, itemAnchoredRefs, itemId]);

  const activeCommentEntry = useMemo(
    () => itemAnchoredRefs.find((entry) => entry.reference.id === inputContext?.activeCommentReferenceId),
    [itemAnchoredRefs, inputContext?.activeCommentReferenceId],
  );

  return (
    <div
      ref={stageRef}
      className="assistant-prose-stage"
      data-annotatable-item-id={enabled ? itemId : undefined}
    >
      <div className="prose-annot-highlights" aria-hidden="true">
        {renderedAnnotations.map((item) => {
          const isActive =
            inputContext?.activeCommentReferenceId === item.reference.id
            || inputContext?.inspectedReferenceId === item.reference.id;
          if (!isActive) return null;
          return item.rects.map((rect, rectIdx) => (
            <div
              key={`${item.reference.id}-rect-${rectIdx}`}
              className="annot-rect is-active"
              style={{
                left: `${rect.left - 1}px`,
                top: `${rect.top + 1}px`,
                width: `${rect.width + 2}px`,
                height: `${Math.max(16, rect.height - 2)}px`,
              }}
            />
          ));
        })}
        {recalledRects.map((rect, idx) => (
          <div
            key={`recall-${itemId}-${idx}`}
            className="annot-rect annot-rect--recall"
            style={{
              left: `${rect.left - 1}px`,
              top: `${rect.top + 1}px`,
              width: `${rect.width + 2}px`,
              height: `${Math.max(16, rect.height - 2)}px`,
            }}
          />
        ))}
      </div>

      <div
        ref={proseHostRef}
        className="assistant-prose-host"
        onMouseUp={handleMouseUp}
      >
        {children}
      </div>

      {renderedAnnotations.length > 0 && (
        <div className="prose-annot-badges">
          {renderedAnnotations.map((item) => {
            const isHovered = inputContext?.hoveredReferenceId === item.reference.id;
            const isActive = inputContext?.activeCommentReferenceId === item.reference.id;
            return (
              <button
                key={item.reference.id}
                ref={(el) => {
                  if (el) badgeRefs.current.set(item.reference.id, el);
                  else badgeRefs.current.delete(item.reference.id);
                }}
                type="button"
                className={`annot-bubble-badge${isHovered ? " is-hover" : ""}${isActive ? " is-active" : ""}`}
                style={{
                  left: `${item.badgeLeft}px`,
                  top: `${item.badgeTop}px`,
                }}
                aria-label={t("批注 {{index}}", { index: item.index })}
                title={item.comment ? t("批注 {{index}}：{{comment}}", { index: item.index, comment: item.comment }) : t("批注 {{index}}（点击添加评论）", { index: item.index })}
                onMouseEnter={() => inputContext?.setHoveredReferenceId(item.reference.id)}
                onMouseLeave={() => inputContext?.setHoveredReferenceId(undefined)}
                onClick={(event) => {
                  event.stopPropagation();
                  inputContext?.setActiveCommentReferenceId(item.reference.id);
                }}
              >
                {item.index}
              </button>
            );
          })}
        </div>
      )}

      {pendingSelection && createPortal(
        <div
          ref={pillRef}
          className={`annot-floating selection-trigger-pill${pillPos?.below ? " is-below" : ""}`}
          role="toolbar"
          aria-label={t("划词操作")}
          style={pillPos ? { left: `${pillPos.left}px`, top: `${pillPos.top}px` } : { left: "-9999px", top: "-9999px" }}
        >
          <button
            type="button"
            className="selection-trigger-pill__btn"
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              void handleTriggerAnnotate();
            }}
          >
            {t("添加到对话")}
          </button>
        </div>,
        document.body,
      )}

      {activeCommentEntry && (
        <ExcerptCommentPopover
          reference={activeCommentEntry.reference}
          anchorElement={badgeRefs.current.get(activeCommentEntry.reference.id) ?? stageRef.current}
          onClose={() => inputContext?.setActiveCommentReferenceId(undefined)}
        />
      )}

      {overlapNotice && (
        <ToastContainer
          toasts={[{
            id: `annot-overlap-${overlapNotice}`,
            message: overlapNotice,
            type: "info",
            duration: 2800,
          }]}
          onDismiss={() => setOverlapNotice(undefined)}
        />
      )}
    </div>
  );
}

function ExcerptCommentPopover({
  reference,
  anchorElement,
  onClose,
}: {
  reference: InputReference;
  anchorElement: HTMLElement | null;
  onClose(): void;
}) {
  const inputContext = useInputContext();
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [comment, setComment] = useState(
    () => inputContext?.excerptPreviews[reference.id]?.comment ?? "",
  );
  const [saving, setSaving] = useState(false);
  const [pos, setPos] = useState<PositionedOverlay | null>(null);
  const [multiline, setMultiline] = useState(false);

  const commentRef = useRef(comment);
  commentRef.current = comment;

  // Sync if preview finishes loading after mount
  useEffect(() => {
    const cached = inputContext?.excerptPreviews[reference.id]?.comment;
    if (cached !== undefined && commentRef.current === "") {
      setComment(cached);
    }
  }, [inputContext?.excerptPreviews, reference.id]);

  const syncTextareaMetrics = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "22px";
    const nextH = Math.min(el.scrollHeight || 22, 88);
    el.style.height = `${Math.max(22, nextH)}px`;
    setMultiline(nextH > 28);
  }, []);

  const updatePosition = useCallback(() => {
    if (!popoverRef.current || !anchorElement) return;
    const rect = anchorElement.getBoundingClientRect();
    const bounds = getWorkspaceBounds(anchorElement);
    setPos(
      computeFloatingPosition(
        popoverRef.current,
        {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
        bounds,
        "above",
        "center",
        7,
      ),
    );
  }, [anchorElement]);

  useLayoutEffect(() => {
    syncTextareaMetrics();
    updatePosition();
  }, [comment, syncTextareaMetrics, updatePosition]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const commitAndClose = useCallback(async () => {
    if (saving || !inputContext) {
      onClose();
      return;
    }
    const existing = inputContext.excerptPreviews[reference.id]?.comment ?? "";
    const trimmed = commentRef.current.trim();
    if (trimmed !== existing.trim()) {
      setSaving(true);
      try {
        await inputContext.updateExcerptComment(reference, trimmed);
      } finally {
        setSaving(false);
      }
    }
    onClose();
  }, [saving, inputContext, reference, onClose]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (target?.closest?.(".annot-bubble-badge")) return;
      void commitAndClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [commitAndClose]);

  const hasText = comment.trim().length > 0;

  return createPortal(
    <div
      ref={popoverRef}
      className={`annot-floating comment-pill-popover${multiline ? " is-multiline" : ""}${pos?.below ? " is-below" : ""}`}
      role="dialog"
      aria-label={t("添加批注评论")}
      style={pos ? { left: `${pos.left}px`, top: `${pos.top}px` } : { left: "-9999px", top: "-9999px" }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        rows={1}
        className="field-bare comment-pill-popover__input"
        placeholder={t("添加可选评论...")}
        value={comment}
        disabled={saving}
        onChange={(event) => setComment(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void commitAndClose();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      />
      <button
        type="button"
        className={`comment-pill-popover__confirm ${hasText ? "is-ready" : "is-optional"}`}
        disabled={saving}
        title={hasText ? t("保存评论 (Enter)") : t("确认（保留纯引用）")}
        aria-label={t("确认批注")}
        onClick={(event) => {
          event.stopPropagation();
          void commitAndClose();
        }}
      >
        <CheckmarkIcon />
      </button>
    </div>,
    document.body,
  );
}

export function ExcerptReferenceStrip({
  references,
  onRemove,
  onReplace,
}: {
  references: readonly InputReference[];
  onRemove?: ((id: string) => void) | undefined;
  onReplace?: ((oldId: string, nextReference: InputReference) => void) | undefined;
}) {
  const inputContext = useInputContext();
  const [inspectIndex, setInspectIndex] = useState<number | null>(null);
  const chipRefs = useRef(new Map<string, HTMLElement>());

  useEffect(() => {
    if (!inputContext) return;
    for (const ref of references) {
      if (!inputContext.excerptPreviews[ref.id]) {
        void inputContext.ensureExcerptPreview(ref.id);
      }
    }
  }, [references, inputContext]);

  useEffect(() => {
    if (inspectIndex !== null && inspectIndex >= references.length) {
      setInspectIndex(references.length > 0 ? references.length - 1 : null);
    }
  }, [inspectIndex, references.length]);

  const activeReference = inspectIndex !== null ? references[inspectIndex] : undefined;
  const setInspectedRef = useRef(inputContext?.setInspectedReferenceId);
  setInspectedRef.current = inputContext?.setInspectedReferenceId;

  useEffect(() => {
    setInspectedRef.current?.(activeReference?.id);
  }, [activeReference?.id]);

  useEffect(() => () => {
    setInspectedRef.current?.(undefined);
  }, []);

  return (
    <>
      <div className="excerpt-ref-strip" aria-label={t("引用文本")}>
        {references.map((reference, index) => {
          const preview = inputContext?.excerptPreviews[reference.id];
          const displayLabel = reference.label || preview?.text || t("选中内容");
          const hasComment = Boolean(preview?.comment);
          const isHovered = inputContext?.hoveredReferenceId === reference.id;
          const isActive = inspectIndex === index;

          return (
            <div
              key={reference.id}
              ref={(el) => {
                if (el) chipRefs.current.set(reference.id, el);
                else chipRefs.current.delete(reference.id);
              }}
              data-shelf-ref-id={reference.id}
              className={`excerpt-chip${isHovered ? " is-hover" : ""}${isActive ? " is-active" : ""}`}
            >
              <button
                type="button"
                className="excerpt-chip__main"
                title={hasComment ? t("{{displayLabel}}\n评论：{{comment}}", { displayLabel, comment: preview?.comment }) : t("查看引用文本：{{displayLabel}}", { displayLabel })}
                onClick={(event) => {
                  event.stopPropagation();
                  setInspectIndex(index);
                }}
              >
                <span className="excerpt-soft-num">{index + 1}</span>
                <span className="excerpt-chip__label">{displayLabel}</span>
                {hasComment && (
                  <span className="excerpt-chip__comment-dot" aria-label={t("包含用户评论")} />
                )}
              </button>
              {onRemove && (
                <button
                  type="button"
                  className="excerpt-chip__remove"
                  aria-label={t("移除 {{displayLabel}}", { displayLabel })}
                  title={t("移除 {{displayLabel}}", { displayLabel })}
                  onClick={(event) => {
                    event.stopPropagation();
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

      {activeReference && inspectIndex !== null && (
        <ExcerptInspectorPopover
          references={references}
          activeIndex={inspectIndex}
          readOnly={false}
          anchorElement={chipRefs.current.get(activeReference.id) ?? null}
          preferredPlacement="above"
          onSelectIndex={setInspectIndex}
          onRemove={onRemove}
          onReplace={onReplace}
          onClose={() => setInspectIndex(null)}
        />
      )}
    </>
  );
}

export function SentExcerptCards({
  references,
}: {
  references: readonly InputReference[];
}) {
  const inputContext = useInputContext();
  const [inspectIndex, setInspectIndex] = useState<number | null>(null);
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (!inputContext) return;
    for (const ref of references) {
      if (!inputContext.excerptPreviews[ref.id]) {
        void inputContext.ensureExcerptPreview(ref.id);
      }
    }
  }, [references, inputContext]);

  const activeReference = inspectIndex !== null ? references[inspectIndex] : undefined;
  const setRecalledRef = useRef(inputContext?.setRecalledReference);
  setRecalledRef.current = inputContext?.setRecalledReference;
  const activeSentIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (activeReference) {
      activeSentIdRef.current = activeReference.id;
      setRecalledRef.current?.(activeReference);
    } else if (activeSentIdRef.current) {
      activeSentIdRef.current = undefined;
      setRecalledRef.current?.(undefined);
    }
  }, [activeReference]);

  useEffect(() => () => {
    if (activeSentIdRef.current) {
      setRecalledRef.current?.(undefined);
    }
  }, []);

  return (
    <>
      <div className="sent-quotes-stack" aria-label={t("引用文本")}>
        {references.map((reference, index) => {
          const preview = inputContext?.excerptPreviews[reference.id];
          const excerptText = reference.label || preview?.text || t("选中内容");
          const comment = preview?.comment;
          const isActive = inspectIndex === index;

          return (
            <button
              key={reference.id}
              ref={(el) => {
                if (el) cardRefs.current.set(reference.id, el);
                else cardRefs.current.delete(reference.id);
              }}
              type="button"
              data-shelf-ref-id={reference.id}
              className={`sent-quote-card${comment ? "" : " sent-quote-card--bare"}${isActive ? " is-active" : ""}`}
              title={t("查看引用文本：{{excerptText}}", { excerptText })}
              onClick={(event) => {
                event.stopPropagation();
                setInspectIndex(index);
              }}
            >
              <span className="excerpt-soft-num sent-quote-card__num">{index + 1}</span>
              <span className="sent-quote-card__content">
                <span className="sent-quote-card__excerpt">{excerptText}</span>
                {comment && (
                  <span className="sent-quote-card__comment">{comment}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {activeReference && inspectIndex !== null && (
        <ExcerptInspectorPopover
          references={references}
          activeIndex={inspectIndex}
          readOnly
          anchorElement={cardRefs.current.get(activeReference.id) ?? null}
          preferredPlacement="below"
          onSelectIndex={setInspectIndex}
          onClose={() => {
            setInspectIndex(null);
            inputContext?.setRecalledReference(undefined);
          }}
        />
      )}
    </>
  );
}

function ExcerptInspectorPopover({
  references,
  activeIndex,
  readOnly,
  anchorElement,
  preferredPlacement,
  onSelectIndex,
  onRemove,
  onReplace,
  onClose,
}: {
  references: readonly InputReference[];
  activeIndex: number;
  readOnly: boolean;
  anchorElement: HTMLElement | null;
  preferredPlacement: "above" | "below";
  onSelectIndex: (index: number) => void;
  onRemove?: ((id: string) => void) | undefined;
  onReplace?: ((oldId: string, nextReference: InputReference) => void) | undefined;
  onClose: () => void;
}) {
  const inputContext = useInputContext();
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const reference = references[activeIndex];
  const preview = reference ? inputContext?.excerptPreviews[reference.id] : undefined;

  const [editing, setEditing] = useState(false);
  const [draftComment, setDraftComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [pos, setPos] = useState<PositionedOverlay | null>(null);

  useEffect(() => {
    if (reference && !preview && inputContext) {
      void inputContext.ensureExcerptPreview(reference.id);
    }
  }, [reference, preview, inputContext]);

  useEffect(() => {
    setEditing(false);
    setDraftComment(preview?.comment ?? "");
  }, [reference?.id, preview?.comment]);

  useEffect(() => {
    const trigger = document.activeElement;
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus();
      }
    };
  }, []);

  const updatePosition = useCallback(() => {
    if (!popoverRef.current || !anchorElement) return;
    const rect = anchorElement.getBoundingClientRect();
    const bounds = getWorkspaceBounds(anchorElement);
    setPos(
      computeFloatingPosition(
        popoverRef.current,
        {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
        bounds,
        preferredPlacement,
        "left",
        8,
      ),
    );
  }, [anchorElement, preferredPlacement]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, editing, preview?.text, preview?.comment, activeIndex]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (target?.closest?.(".excerpt-chip, .sent-quote-card")) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (editing) {
          setEditing(false);
          setDraftComment(preview?.comment ?? "");
        } else {
          onClose();
        }
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [editing, preview?.comment, onClose]);

  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  if (!reference) return null;

  const fullText = preview?.text ?? reference.label;
  const savedComment = preview?.comment;

  const handleSaveComment = async () => {
    if (!inputContext || saving) return;
    setSaving(true);
    try {
      await inputContext.updateExcerptComment(reference, draftComment, onReplace);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      className={`annot-floating quote-inspector-popover${pos?.below ? " is-below" : ""}`}
      role="dialog"
      aria-label={reference.label || t("引用文本")}
      style={pos ? { left: `${pos.left}px`, top: `${pos.top}px` } : { left: "-9999px", top: "-9999px" }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="quote-inspector__grid">
        <span className="quote-inspector__num">{activeIndex + 1}.</span>

        <div className="quote-inspector__body">
          <div className="quote-inspector__head">
            <span className="quote-inspector__label">{t("所选文本：")}</span>
            {!readOnly && (
              <div className="quote-inspector__tools">
                <button
                  type="button"
                  className="quote-inspector__icon-btn"
                  aria-label={t("编辑评论")}
                  title={t("编辑评论")}
                  onClick={() => {
                    setDraftComment(savedComment ?? "");
                    setEditing(true);
                  }}
                >
                  <EditIcon />
                </button>
                {onRemove && (
                  <button
                    type="button"
                    className="quote-inspector__icon-btn quote-inspector__icon-btn--danger"
                    aria-label={t("删除引用")}
                    title={t("删除引用")}
                    onClick={() => onRemove(reference.id)}
                  >
                    <TrashIcon />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="quote-inspector__excerpt">{fullText}</div>

          {editing ? (
            <div className="quote-inspector__editor">
              <span className="quote-inspector__label">{t("用户评论：")}</span>
              <textarea
                ref={textareaRef}
                rows={2}
                className="quote-inspector__textarea"
                placeholder={t("输入对这段内容的批注说明...")}
                value={draftComment}
                disabled={saving}
                onChange={(event) => setDraftComment(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSaveComment();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setEditing(false);
                    setDraftComment(savedComment ?? "");
                  }
                }}
              />
              <div className="quote-inspector__editor-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  disabled={saving}
                  onClick={() => {
                    setEditing(false);
                    setDraftComment(savedComment ?? "");
                  }}
                >
                  {t("取消")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  loading={saving}
                  onClick={() => void handleSaveComment()}
                >
                  {t("保存")}
                </Button>
              </div>
            </div>
          ) : savedComment ? (
            <div className="quote-inspector__comment-section">
              <span className="quote-inspector__label">{t("用户评论：")}</span>
              <p className="quote-inspector__comment-text">{savedComment}</p>
            </div>
          ) : !readOnly ? (
            <button
              type="button"
              className="quote-inspector__add-btn"
              onClick={() => {
                setDraftComment("");
                setEditing(true);
              }}
            >
              <PlusIcon />
              <span>{t("添加评论")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {references.length > 1 && (
        <div className="quote-inspector__pager">
          <span>{`${activeIndex + 1} / ${references.length}`}</span>
          <div className="quote-inspector__pager-nav">
            <button
              type="button"
              className="quote-inspector__icon-btn"
              aria-label={t("上一条引用")}
              title={t("上一条")}
              onClick={() => onSelectIndex((activeIndex - 1 + references.length) % references.length)}
            >
              <ChevronRightIcon className="menu-item-icon-svg quote-inspector__prev-icon" />
            </button>
            <button
              type="button"
              className="quote-inspector__icon-btn"
              aria-label={t("下一条引用")}
              title={t("下一条")}
              onClick={() => onSelectIndex((activeIndex + 1) % references.length)}
            >
              <ChevronRightIcon />
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
