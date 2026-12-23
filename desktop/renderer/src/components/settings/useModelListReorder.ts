import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { ModelId, ModelOption } from "../../contracts.js";
import { t } from "../../../../shared/i18n/index.js";

const DRAG_THRESHOLD_PX = 4;
const DROP_MARKER_INSET_PX = 14;
const AUTOSCROLL_MAX_SPEED_PX_PER_SEC = 560;
const FLIP_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

export function reorderModelIds(
  ids: readonly ModelId[],
  fromIndex: number,
  dropIndex: number,
): ModelId[] {
  if (fromIndex < 0 || fromIndex >= ids.length) return [...ids];
  if (dropIndex === fromIndex || dropIndex === fromIndex + 1) return [...ids];
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return [...ids];
  const insertAt = dropIndex > fromIndex ? dropIndex - 1 : dropIndex;
  next.splice(insertAt, 0, moved);
  return next;
}

function sameOrder(a: readonly ModelId[], b: readonly ModelId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface DragState {
  modelId: ModelId;
  modelName: string;
  row: HTMLLIElement;
  pointerId: number;
  startY: number;
  lastClientY: number;
  startScrollTop: number;
  scrollEl: HTMLElement | null;
  started: boolean;
  fromIndex: number;
  dropIndex: number;
  rafId: number;
  lastFrameTime: number;
}

interface KeyboardGrabState {
  modelId: ModelId;
  modelName: string;
  originalOrder: ModelId[];
  startIndex: number;
}

interface PendingFlip {
  rects: Map<ModelId, DOMRect>;
  movedId: ModelId;
  keepElevated: boolean;
}

interface UseModelListReorderOptions {
  models: ModelOption[];
  enabled: boolean;
  onCommitOrder: (nextOrder: ModelId[], movedId: ModelId) => Promise<void>;
}

export function useModelListReorder({
  models,
  enabled,
  onCommitOrder,
}: UseModelListReorderOptions) {
  const [optimisticOrder, setOptimisticOrder] = useState<ModelId[] | undefined>(undefined);
  const [grabbedModelId, setGrabbedModelId] = useState<ModelId | undefined>(undefined);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const listRef = useRef<HTMLUListElement | null>(null);
  const rowRefs = useRef<Map<ModelId, HTMLLIElement>>(new Map());
  const dragStateRef = useRef<DragState | null>(null);
  const kbdGrabRef = useRef<KeyboardGrabState | null>(null);
  const pendingFlipRef = useRef<PendingFlip | null>(null);
  const pendingFocusIdRef = useRef<ModelId | null>(null);
  const isProgrammaticFocusRef = useRef(false);
  const liveTimerRef = useRef<number | undefined>(undefined);

  const orderedModels = useMemo(() => {
    if (!optimisticOrder) return models;
    const byId = new Map(models.map((model) => [model.id, model]));
    const resolved = optimisticOrder
      .map((id) => byId.get(id))
      .filter((model): model is ModelOption => Boolean(model));
    return resolved.length === models.length ? resolved : models;
  }, [models, optimisticOrder]);

  const orderedModelsRef = useRef(orderedModels);
  orderedModelsRef.current = orderedModels;

  const onCommitOrderRef = useRef(onCommitOrder);
  onCommitOrderRef.current = onCommitOrder;

  const announce = useCallback((message: string) => {
    setLiveAnnouncement("");
    if (liveTimerRef.current !== undefined) {
      window.clearTimeout(liveTimerRef.current);
    }
    liveTimerRef.current = window.setTimeout(() => {
      setLiveAnnouncement(message);
    }, 120);
  }, []);

  const clearDropMarker = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    delete list.dataset.drop;
    list.style.removeProperty("--drop-x");
    list.style.removeProperty("--drop-y");
    list.style.removeProperty("--drop-w");
  }, []);

  const captureRowRects = useCallback((): Map<ModelId, DOMRect> => {
    const rects = new Map<ModelId, DOMRect>();
    for (const model of orderedModelsRef.current) {
      const row = rowRefs.current.get(model.id);
      if (row) {
        rects.set(model.id, row.getBoundingClientRect());
      }
    }
    return rects;
  }, []);

  const computeDropIndex = useCallback((clientY: number): number => {
    const list = listRef.current;
    const current = orderedModelsRef.current;
    if (!list) return current.length;
    const listRect = list.getBoundingClientRect();
    const clampedY = Math.max(listRect.top, Math.min(listRect.bottom, clientY));
    const pointerYInList = clampedY - listRect.top + list.scrollTop - list.clientTop;

    for (let index = 0; index < current.length; index += 1) {
      const row = rowRefs.current.get(current[index]!.id);
      if (!row) continue;
      const midpoint = row.offsetTop + row.offsetHeight / 2;
      if (pointerYInList < midpoint) {
        return index;
      }
    }
    return current.length;
  }, []);

  const updateDropMarker = useCallback((fromIndex: number, dropIndex: number) => {
    const list = listRef.current;
    if (!list) return;
    if (dropIndex === fromIndex || dropIndex === fromIndex + 1) {
      clearDropMarker();
      return;
    }

    const current = orderedModelsRef.current;
    const listRect = list.getBoundingClientRect();
    let y: number;
    if (dropIndex < current.length) {
      const nextRow = rowRefs.current.get(current[dropIndex]!.id);
      const prevRow = dropIndex > 0 ? rowRefs.current.get(current[dropIndex - 1]!.id) : undefined;
      if (nextRow && prevRow && dropIndex - 1 !== fromIndex) {
        y = (prevRow.getBoundingClientRect().bottom + nextRow.getBoundingClientRect().top) / 2;
      } else {
        y = nextRow ? nextRow.getBoundingClientRect().top : listRect.top;
      }
    } else {
      const lastModel = current[current.length - 1];
      const lastRow = lastModel ? rowRefs.current.get(lastModel.id) : undefined;
      y = lastRow ? lastRow.getBoundingClientRect().bottom : listRect.bottom;
    }

    list.dataset.drop = "true";
    list.style.setProperty("--drop-x", `${listRect.left + DROP_MARKER_INSET_PX}px`);
    list.style.setProperty("--drop-y", `${y}px`);
    list.style.setProperty("--drop-w", `${Math.max(0, listRect.width - DROP_MARKER_INSET_PX * 2)}px`);
  }, [clearDropMarker]);

  const persistOrder = useCallback(async (nextOrder: ModelId[], movedId: ModelId) => {
    setOptimisticOrder(nextOrder);
    try {
      await onCommitOrderRef.current(nextOrder, movedId);
    } finally {
      setOptimisticOrder(undefined);
    }
  }, []);

  const endKeyboardGrab = useCallback(({ commit }: { commit: boolean }) => {
    const active = kbdGrabRef.current;
    if (!active) return;
    kbdGrabRef.current = null;
    setGrabbedModelId(undefined);

    const currentOrder = orderedModelsRef.current.map((model) => model.id);
    const changed = !sameOrder(currentOrder, active.originalOrder);

    if (!commit && changed) {
      pendingFlipRef.current = {
        rects: captureRowRects(),
        movedId: active.modelId,
        keepElevated: false,
      };
      pendingFocusIdRef.current = active.modelId;
      setOptimisticOrder(undefined);
      announce(t("已取消排序，{{modelName}} 回到第 {{startIndex}} 位", { modelName: active.modelName, startIndex: active.startIndex + 1 }));
      return;
    }

    if (commit && changed) {
      const newPosition = currentOrder.indexOf(active.modelId) + 1;
      announce(t("已放下 {{modelName}} 在第 {{newPosition}} 位", { modelName: active.modelName, newPosition }));
      void persistOrder(currentOrder, active.modelId);
      return;
    }

    if (!commit) {
      announce(t("已取消排序，{{modelName}} 保持在第 {{startIndex}} 位", { modelName: active.modelName, startIndex: active.startIndex + 1 }));
    }
  }, [announce, captureRowRects, persistOrder]);

  const stopAutoscroll = useCallback((state: DragState) => {
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }, []);

  const endPointerDrag = useCallback(({ commit, cancelled = false }: { commit: boolean; cancelled?: boolean }) => {
    const state = dragStateRef.current;
    if (!state) return;
    dragStateRef.current = null;

    stopAutoscroll(state);
    document.documentElement.classList.remove("is-model-reordering");
    clearDropMarker();

    if (state.row.hasPointerCapture?.(state.pointerId)) {
      try {
        state.row.releasePointerCapture(state.pointerId);
      } catch {
        // Ignore release errors when the pointer is already released.
      }
    }

    if (!state.started) return;

    const currentIds = orderedModelsRef.current.map((model) => model.id);
    const nextOrder = reorderModelIds(currentIds, state.fromIndex, state.dropIndex);

    if (commit && !sameOrder(currentIds, nextOrder)) {
      const beforeRects = captureRowRects();
      delete state.row.dataset.dragging;
      state.row.style.removeProperty("translate");
      pendingFlipRef.current = {
        rects: beforeRects,
        movedId: state.modelId,
        keepElevated: true,
      };
      const newPosition = nextOrder.indexOf(state.modelId) + 1;
      announce(t("{{modelName}} 已移至第 {{newPosition}} 位，共 {{count}} 项", { modelName: state.modelName, newPosition, count: nextOrder.length }));
      void persistOrder(nextOrder, state.modelId);
      return;
    }

    const currentRect = state.row.getBoundingClientRect();
    delete state.row.dataset.dragging;
    state.row.style.removeProperty("translate");
    const targetRect = state.row.getBoundingClientRect();
    const dy = currentRect.top - targetRect.top;

    if (!prefersReducedMotion() && Math.abs(dy) > 0.5 && typeof state.row.animate === "function") {
      state.row.dataset.settling = "true";
      const animation = state.row.animate(
        [{ translate: `0px ${dy}px` }, { translate: "0px 0px" }],
        { duration: 240, easing: FLIP_EASING },
      );
      void animation.finished.then(() => {
        if (state.row.dataset.dragging !== "true") {
          delete state.row.dataset.settling;
        }
      }).catch(() => {
        if (state.row.dataset.dragging !== "true") {
          delete state.row.dataset.settling;
        }
      });
    }

    if (cancelled) {
      announce(t("已取消调整 {{modelName}} 的顺序", { modelName: state.modelName }));
    }
  }, [announce, captureRowRects, clearDropMarker, persistOrder, stopAutoscroll]);

  const applyDragPosition = useCallback((state: DragState, clientY: number) => {
    state.lastClientY = clientY;
    const scrollDelta = (state.scrollEl?.scrollTop ?? 0) - state.startScrollTop;
    const dy = clientY - state.startY + scrollDelta;
    state.row.style.translate = `0px ${dy}px`;
    state.dropIndex = computeDropIndex(clientY);
    updateDropMarker(state.fromIndex, state.dropIndex);
  }, [computeDropIndex, updateDropMarker]);

  const startAutoscroll = useCallback((state: DragState) => {
    if (!state.scrollEl || state.rafId) return;
    state.lastFrameTime = performance.now();

    const tick = (now: number) => {
      if (dragStateRef.current !== state || !state.started || !state.scrollEl) {
        state.rafId = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - state.lastFrameTime) / 1000));
      state.lastFrameTime = now;

      const container = state.scrollEl;
      const rect = container.getBoundingClientRect();
      const edgeZone = Math.min(state.row.offsetHeight || 52, rect.height / 3);

      let velocity = 0;
      if (edgeZone > 0) {
        if (state.lastClientY < rect.top + edgeZone) {
          const factor = Math.min(2, (rect.top + edgeZone - state.lastClientY) / edgeZone);
          velocity = -AUTOSCROLL_MAX_SPEED_PX_PER_SEC * factor;
        } else if (state.lastClientY > rect.bottom - edgeZone) {
          const factor = Math.min(2, (state.lastClientY - (rect.bottom - edgeZone)) / edgeZone);
          velocity = AUTOSCROLL_MAX_SPEED_PX_PER_SEC * factor;
        }
      }

      if (velocity !== 0) {
        const previousTop = container.scrollTop;
        container.scrollTop = Math.max(
          0,
          Math.min(container.scrollHeight - container.clientHeight, previousTop + velocity * dt),
        );
        if (container.scrollTop !== previousTop) {
          applyDragPosition(state, state.lastClientY);
        }
      }

      state.rafId = window.requestAnimationFrame(tick);
    };

    state.rafId = window.requestAnimationFrame(tick);
  }, [applyDragPosition]);

  useEffect(() => {
    const handlePointerMove = (event: globalThis.PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || event.pointerId !== state.pointerId) return;

      if (!state.started) {
        if (Math.abs(event.clientY - state.startY) < DRAG_THRESHOLD_PX) return;
        state.started = true;
        state.row.dataset.dragging = "true";
        document.documentElement.classList.add("is-model-reordering");
        startAutoscroll(state);
      }

      applyDragPosition(state, event.clientY);
    };

    const handlePointerUp = (event: globalThis.PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      endPointerDrag({ commit: true });
    };

    const handlePointerCancel = (event: globalThis.PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      endPointerDrag({ commit: false, cancelled: true });
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && dragStateRef.current) {
        // Escape belongs to the drag; keep it from reaching page-level close handlers.
        event.preventDefault();
        event.stopPropagation();
        endPointerDrag({ commit: false, cancelled: true });
      }
    };

    // Wheel or trackpad scrolling moves the list under a stationary pointer.
    const handleScroll = () => {
      const state = dragStateRef.current;
      if (!state?.started) return;
      applyDragPosition(state, state.lastClientY);
    };

    document.addEventListener("pointermove", handlePointerMove);
    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("pointercancel", handlePointerCancel);
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointercancel", handlePointerCancel);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("scroll", handleScroll, true);
    };
  }, [applyDragPosition, endPointerDrag, startAutoscroll]);

  useEffect(() => {
    if (!enabled) {
      if (dragStateRef.current) {
        endPointerDrag({ commit: false });
      }
      if (kbdGrabRef.current) {
        endKeyboardGrab({ commit: false });
      }
    }
  }, [enabled, endKeyboardGrab, endPointerDrag]);

  useEffect(() => () => {
    if (liveTimerRef.current !== undefined) {
      window.clearTimeout(liveTimerRef.current);
    }
    if (dragStateRef.current) {
      stopAutoscroll(dragStateRef.current);
      dragStateRef.current = null;
    }
    document.documentElement.classList.remove("is-model-reordering");
  }, [stopAutoscroll]);

  useLayoutEffect(() => {
    const focusId = pendingFocusIdRef.current;
    if (focusId) {
      pendingFocusIdRef.current = null;
      const focusRow = rowRefs.current.get(focusId);
      if (focusRow) {
        isProgrammaticFocusRef.current = true;
        focusRow.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        focusRow.focus({ preventScroll: true });
        isProgrammaticFocusRef.current = false;
      }
    }

    const flip = pendingFlipRef.current;
    if (!flip) return;
    pendingFlipRef.current = null;

    if (prefersReducedMotion()) return;

    for (const model of orderedModels) {
      const row = rowRefs.current.get(model.id);
      const oldRect = flip.rects.get(model.id);
      if (!row || !oldRect || typeof row.animate !== "function") continue;
      const newRect = row.getBoundingClientRect();
      const dx = oldRect.left - newRect.left;
      const dy = oldRect.top - newRect.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

      const isMoved = model.id === flip.movedId;
      if (isMoved && flip.keepElevated) {
        row.dataset.settling = "true";
      }

      const animation = row.animate(
        [{ translate: `${dx}px ${dy}px` }, { translate: "0px 0px" }],
        { duration: isMoved ? 260 : 240, easing: FLIP_EASING },
      );

      if (isMoved && flip.keepElevated) {
        void animation.finished.then(() => {
          if (row.dataset.dragging !== "true") {
            delete row.dataset.settling;
          }
        }).catch(() => {
          if (row.dataset.dragging !== "true") {
            delete row.dataset.settling;
          }
        });
      }
    }
  }, [orderedModels]);

  const setRowRef = useCallback((modelId: ModelId) => (node: HTMLLIElement | null) => {
    if (node) {
      rowRefs.current.set(modelId, node);
    } else {
      rowRefs.current.delete(modelId);
    }
  }, []);

  const handleRowPointerDown = useCallback((model: ModelOption, index: number) => (
    event: PointerEvent<HTMLLIElement>,
  ) => {
    if (!enabled || dragStateRef.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) {
      return;
    }

    if (kbdGrabRef.current) {
      endKeyboardGrab({ commit: true });
    }

    const row = event.currentTarget;
    row.getAnimations?.().forEach((animation) => animation.finish());
    delete row.dataset.settling;

    try {
      row.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }

    const scrollEl = listRef.current?.closest<HTMLElement>(".settings-content-col") ?? null;
    dragStateRef.current = {
      modelId: model.id,
      modelName: model.name,
      row,
      pointerId: event.pointerId,
      startY: event.clientY,
      lastClientY: event.clientY,
      startScrollTop: scrollEl?.scrollTop ?? 0,
      scrollEl,
      started: false,
      fromIndex: index,
      dropIndex: index,
      rafId: 0,
      lastFrameTime: 0,
    };
  }, [enabled, endKeyboardGrab]);

  const handleRowLostPointerCapture = useCallback((event: PointerEvent<HTMLLIElement>) => {
    const state = dragStateRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    endPointerDrag({ commit: false });
  }, [endPointerDrag]);

  const handleRowKeyDown = useCallback((model: ModelOption, index: number) => (
    event: KeyboardEvent<HTMLLIElement>,
  ) => {
    if (!enabled || event.target !== event.currentTarget) return;

    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (kbdGrabRef.current?.modelId === model.id) {
        endKeyboardGrab({ commit: true });
      } else {
        if (kbdGrabRef.current) {
          endKeyboardGrab({ commit: true });
        }
        const originalOrder = orderedModelsRef.current.map((item) => item.id);
        kbdGrabRef.current = {
          modelId: model.id,
          modelName: model.name,
          originalOrder,
          startIndex: index,
        };
        setGrabbedModelId(model.id);
        announce(t("已抓起 {{name}}，当前第 {{index}} 位，使用上下方向键移动，空格放下，Esc 取消", { name: model.name, index: index + 1 }));
      }
      return;
    }

    if (kbdGrabRef.current?.modelId !== model.id) return;

    const currentIds = orderedModelsRef.current.map((item) => item.id);
    const currentIndex = currentIds.indexOf(model.id);
    if (currentIndex < 0) return;

    let targetIndex = currentIndex;
    if (event.key === "ArrowUp") {
      targetIndex = Math.max(0, currentIndex - 1);
    } else if (event.key === "ArrowDown") {
      targetIndex = Math.min(currentIds.length - 1, currentIndex + 1);
    } else if (event.key === "Home") {
      targetIndex = 0;
    } else if (event.key === "End") {
      targetIndex = currentIds.length - 1;
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      endKeyboardGrab({ commit: false });
      return;
    } else {
      return;
    }

    event.preventDefault();
    if (targetIndex === currentIndex) return;

    const nextOrder = [...currentIds];
    nextOrder.splice(currentIndex, 1);
    nextOrder.splice(targetIndex, 0, model.id);

    pendingFlipRef.current = {
      rects: captureRowRects(),
      movedId: model.id,
      keepElevated: false,
    };
    pendingFocusIdRef.current = model.id;
    setOptimisticOrder(nextOrder);
    announce(t("{{name}} 已移至第 {{targetIndex}} 位，共 {{count}} 项", { name: model.name, targetIndex: targetIndex + 1, count: nextOrder.length }));
  }, [announce, captureRowRects, enabled, endKeyboardGrab]);

  const handleRowBlur = useCallback((model: ModelOption) => (event: FocusEvent<HTMLLIElement>) => {
    if (isProgrammaticFocusRef.current || event.target !== event.currentTarget) return;
    if (kbdGrabRef.current?.modelId === model.id) {
      endKeyboardGrab({ commit: true });
    }
  }, [endKeyboardGrab]);

  const handleRowFocus = useCallback((event: FocusEvent<HTMLLIElement>) => {
    if (event.target !== event.currentTarget) return;
    const row = event.currentTarget;
    if (row.matches(":focus-visible") && (row.getAnimations?.().length ?? 0) === 0) {
      row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, []);

  return {
    listRef,
    orderedModels,
    grabbedModelId,
    liveAnnouncement,
    setRowRef,
    handleRowPointerDown,
    handleRowLostPointerCapture,
    handleRowKeyDown,
    handleRowBlur,
    handleRowFocus,
  };
}
